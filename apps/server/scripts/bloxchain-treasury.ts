// Pit Boss's governed treasury on Base Sepolia, built on Bloxchain.
//
// The treasury is a Bloxchain BasicAccount minted from the official BasicFactory. Deposits sit in
// it; the Pit Boss agent has its own key and its own on-chain role, and it can move funds only as
// the account's policy allows:
//
//   - the agent's role (PIT_BOSS_AGENT) may sign an ERC-20 transfer, nothing else;
//   - only the whitelisted token (pUSD, the deposit asset) can be the transfer target;
//   - the broadcaster submits the agent's signed meta-transaction and pays gas;
//   - the owner (a human) holds every other power: config, roles, recovery, the time lock.
//
// The script then proves it on-chain: one transfer the policy allows (COMPLETED), and two it
// refuses: a non-whitelisted token (TargetNotWhitelisted) and a key with no role (NoPermission).
//
// Idempotent: every step is recorded in bloxchain/deployment.json and skipped once done.
//
//   pnpm bloxchain:treasury            # Base Sepolia, keys from .bloxchain/keys.json
//   BLOX_RPC=http://127.0.0.1:8545 BLOX_STATE=/tmp/x.json pnpm bloxchain:treasury   # a local fork
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspect } from 'node:util';
import {
  BaseError,
  createPublicClient,
  createWalletClient,
  decodeErrorResult,
  defineChain,
  encodeAbiParameters,
  erc20Abi,
  formatUnits,
  http,
  keccak256,
  parseEther,
  parseEventLogs,
  parseUnits,
  toBytes,
  toHex,
  type Abi,
  type Address,
  type Chain,
  type Hex,
  type Log,
  type PublicClient,
  type WalletClient,
} from 'viem';
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts';
import {
  BasicFactory,
  EngineBlox,
  GAS_ENVELOPE,
  GUARD_CONTROLLER_FUNCTION_SELECTORS as GC_SEL,
  GUARD_CONTROLLER_OPERATION_TYPES as GC_OP,
  GuardConfigActionType,
  GuardController,
  MetaTransactionSigner,
  RUNTIME_RBAC_FUNCTION_SELECTORS as RBAC_SEL,
  RUNTIME_RBAC_OPERATION_TYPES as RBAC_OP,
  RoleConfigActionType,
  RuntimeRBAC,
  TxAction,
  TxStatus,
  assertNetworkIsOfficial,
  assertOwnedAccount,
  basicFactorySendGasLimit,
  encodeAddFunctionToRole,
  encodeAddTargetToWhitelist,
  encodeAddWallet,
  encodeCreateRole,
  getOfficialAddress,
  getOfficialBasicMint,
  guardConfigBatchExecutionParams,
  metaTxDeadlineFor,
  resolveOfficialNetwork,
  roleConfigBatchExecutionParams,
  createBitmapFromActions,
  getBitValue,
} from '@bloxchain/sdk';
import officialAddresses from '@bloxchain/contracts/official-deployed-addresses.json' with { type: 'json' };
import engineBloxAbi from '@bloxchain/contracts/abi/EngineBlox.abi.json' with { type: 'json' };

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const STATE_PATH = process.env.BLOX_STATE ?? resolve(ROOT, 'bloxchain/deployment.json');
const KEYS_PATH = process.env.BLOX_KEYS ?? resolve(ROOT, '.bloxchain/keys.json');
const RPC = process.env.BLOX_RPC ?? 'https://sepolia.base.org';
const CHAIN_ID = 84532;
const AGENT_ROLE_NAME = 'PIT_BOSS_AGENT';
const AGENT_ROLE = keccak256(toBytes(AGENT_ROLE_NAME));
const ERC20_TRANSFER_OP = keccak256(toHex('ERC20_TRANSFER'));
const TIMELOCK_SEC = 86_400n;
const TRANSFER_GAS = 3_000_000n;
// The SDK's 2M envelope covers a one-grant batch; creating a role with three grants needs more.
const ROLE_BATCH_GAS = 8_000_000n;
// Where the agent moves deposits: the desk Pit Boss trades from.
const DESK = (process.env.BLOX_DESK ?? process.env.FUND_OWNER_ADDRESS ?? '0xFA8864f4CC3DE8e659EF16ee3FcA726408cb186a') as Address;

type Step = { tx?: Hex; at?: string; [k: string]: unknown };
interface State {
  network: string;
  chainId: number;
  explorer: string;
  factory?: Address;
  implementation?: Address;
  owner?: Address;
  broadcaster?: Address;
  recovery?: Address;
  agent?: Address;
  agentRole?: { name: string; hash: Hex };
  desk?: Address;
  tokens?: { pusd?: { address: Address; tx: Hex }; prisk?: { address: Address; tx: Hex } };
  account?: Address;
  steps: Record<string, Step>;
}

const explorer = 'https://sepolia.basescan.org';
const state: State = existsSync(STATE_PATH)
  ? JSON.parse(readFileSync(STATE_PATH, 'utf8'))
  : { network: 'base-sepolia', chainId: CHAIN_ID, explorer, steps: {} };
const save = () => {
  mkdirSync(dirname(STATE_PATH), { recursive: true });
  writeFileSync(STATE_PATH, JSON.stringify(state, null, 2) + '\n');
};
const link = (tx: Hex) => `${explorer}/tx/${tx}`;
const done = (name: string) => !!state.steps[name]?.at;
const mark = (name: string, data: Step) => {
  state.steps[name] = { ...data, at: new Date().toISOString() };
  save();
};

// ------------------------------------------------------------------------------------------
// Keys and clients. Keys never leave this process and are never printed.
// ------------------------------------------------------------------------------------------
const keysFile = JSON.parse(readFileSync(KEYS_PATH, 'utf8')) as { keys: Record<'owner' | 'broadcaster' | 'recovery' | 'agent', Hex> };
const owner = privateKeyToAccount(keysFile.keys.owner);
const broadcaster = privateKeyToAccount(keysFile.keys.broadcaster);
const recovery = privateKeyToAccount(keysFile.keys.recovery);
const agentKey = keysFile.keys.agent;
const agent = privateKeyToAccount(agentKey);

const chain: Chain = defineChain({ id: CHAIN_ID, name: 'Base Sepolia', nativeCurrency: { decimals: 18, name: 'Ether', symbol: 'ETH' }, rpcUrls: { default: { http: [RPC] } } });
const client = createPublicClient({ chain, transport: http(RPC) }) as PublicClient;
const ownerWallet = createWalletClient({ account: owner, chain, transport: http(RPC) }) as WalletClient;
const broadcasterWallet = createWalletClient({ account: broadcaster, chain, transport: http(RPC) }) as WalletClient;

const network = resolveOfficialNetwork(officialAddresses as never, CHAIN_ID);
assertNetworkIsOfficial(network);
const mint = getOfficialBasicMint(network);
const guardDefs = getOfficialAddress(network, 'GuardControllerDefinitions');
const rbacDefs = getOfficialAddress(network, 'RuntimeRBACDefinitions');

function log(msg: string) {
  console.log(msg);
}

// ------------------------------------------------------------------------------------------
// Meta-transactions and inner outcomes
// ------------------------------------------------------------------------------------------
async function signAs(signer: Address, privateKey: Hex, account: Address, p: { handlerSelector: Hex; operationType: Hex; executionSelector: Hex; executionParams: Hex; target: Address; gasLimit: bigint }) {
  const base = new GuardController(client, undefined, account, chain);
  const metaTxParams = await base.createMetaTxParams(account, p.handlerSelector, TxAction.SIGN_META_REQUEST_AND_APPROVE, await metaTxDeadlineFor(client, 3600), 0n, signer);
  const s = new MetaTransactionSigner(client, undefined, account, chain);
  const unsigned = await s.createUnsignedMetaTransactionForNew(
    { requester: signer, target: p.target, value: 0n, gasLimit: p.gasLimit, operationType: p.operationType, executionSelector: p.executionSelector, executionParams: p.executionParams },
    metaTxParams,
  );
  return s.signMetaTransaction(unsigned, signer, privateKey);
}

/** The account's own record of what happened: txId and status from the receipt's events. */
async function innerOutcome(account: Address, logs: readonly Log[]): Promise<{ txId: bigint | null; status: number | null; name: string }> {
  let txId: bigint | null = null;
  for (const eventName of ['TransactionEvent', 'TxExecutionResult'] as const) {
    try {
      const ev = parseEventLogs({ abi: engineBloxAbi as Abi, logs: logs as Log[], eventName }).filter((l) => l.address.toLowerCase() === account.toLowerCase());
      const last = ev[ev.length - 1];
      const id = (last?.args as { txId?: bigint } | undefined)?.txId;
      if (typeof id === 'bigint') {
        txId = id;
        break;
      }
    } catch {
      // try the next event
    }
  }
  if (txId === null) return { txId, status: null, name: 'unknown' };
  const rec = await new GuardController(client, broadcasterWallet, account, chain).getTransaction(txId, broadcaster.address);
  const status = Number((rec as { status?: number | bigint }).status ?? -1);
  const name = (Object.entries(TxStatus).find(([, v]) => v === status)?.[0] as string) ?? String(status);
  return { txId, status, name };
}

/** The error an account recorded for a failed inner execution, if it kept one. */
async function innerError(account: Address, txId: bigint | null): Promise<string> {
  if (txId === null) return 'no record';
  const rec = (await new GuardController(client, broadcasterWallet, account, chain).getTransaction(txId, broadcaster.address)) as { result?: Hex };
  if (!rec.result || rec.result === '0x') return 'no result data';
  try {
    const d = decodeErrorResult({ abi: engineBloxAbi as Abi, data: rec.result });
    return `${d.errorName}(${(d.args ?? []).map(String).join(', ')})`;
  } catch {
    return rec.result.slice(0, 74);
  }
}

/** Decodes a revert's custom error by replaying the transaction against the state before it. */
async function revertReason(hash: Hex): Promise<string> {
  const tx = await client.getTransaction({ hash });
  // Replay against the state before the transaction; public nodes that don't keep history return no
  // revert data for that, so fall back to the latest state (a refused request changed nothing).
  for (const blockNumber of [tx.blockNumber! - 1n, undefined]) {
    try {
      await client.call({ account: tx.from, to: tx.to!, data: tx.input, gas: tx.gas, blockNumber });
      return 'no revert on replay';
    } catch (err) {
      // The revert data sits in viem's error chain, not always in the message.
      const data = err instanceof BaseError ? (err.walk((e) => typeof (e as { data?: unknown }).data === 'string') as { data?: Hex } | null)?.data : undefined;
      if (data && data.length >= 10) return decodeRevert(`custom error ${data.slice(0, 10)}:${data.slice(10)}`);
      const msg = err instanceof Error ? err.message : String(err);
      if (blockNumber !== undefined && !/custom error/i.test(msg)) continue;
      return decodeRevert(msg);
    }
  }
  return 'no revert data';
}

/** Names a revert's custom error using the EngineBlox ABI. */
function decodeRevert(msg: string): string {
  const data = msg.match(/custom error (0x[0-9a-f]{8})[:\s]*([0-9a-f]*)/i);
  if (data) {
    try {
      const d = decodeErrorResult({ abi: engineBloxAbi as Abi, data: (data[1]! + data[2]!) as Hex });
      return `${d.errorName}(${(d.args ?? []).map(String).join(', ')})`;
    } catch {
      return `custom error ${data[1]}`;
    }
  }
  return msg.split('\n')[0]!.slice(0, 160);
}

// ------------------------------------------------------------------------------------------
// Steps
// ------------------------------------------------------------------------------------------
async function ensureGas() {
  const want = parseEther('0.004');
  const bal = await client.getBalance({ address: broadcaster.address });
  if (bal >= want) return;
  const ownerBal = await client.getBalance({ address: owner.address });
  if (ownerBal < parseEther('0.006')) throw new Error(`Fund the owner ${owner.address} with Base Sepolia ETH first (has ${formatUnits(ownerBal, 18)}).`);
  const hash = await ownerWallet.sendTransaction({ account: owner, chain, to: broadcaster.address, value: parseEther('0.005') });
  await client.waitForTransactionReceipt({ hash });
  log(`gas: owner sent 0.005 ETH to the broadcaster  ${link(hash)}`);
}

async function deployTokens() {
  state.tokens ??= {};
  const artifact = JSON.parse(readFileSync(resolve(ROOT, 'contracts/out/PitTestToken.sol/PitTestToken.json'), 'utf8')) as { abi: Abi; bytecode: { object: Hex } };
  for (const [key, name, symbol, decimals] of [
    ['pusd', 'Pit Test USD', 'pUSD', 6],
    ['prisk', 'Pit Test Risk', 'pRISK', 18],
  ] as const) {
    if (state.tokens[key]) continue;
    const hash = await ownerWallet.deployContract({ account: owner, chain, abi: artifact.abi, bytecode: artifact.bytecode.object, args: [name, symbol, decimals] });
    const r = await client.waitForTransactionReceipt({ hash });
    state.tokens[key] = { address: r.contractAddress!, tx: hash };
    save();
    log(`token: ${symbol} at ${r.contractAddress}  ${link(hash)}`);
  }
}

async function mintAccount() {
  if (state.account) return;
  const factory = new BasicFactory(client, ownerWallet, mint.factory, chain, basicFactorySendGasLimit(network));
  const params = { initialOwner: owner.address, broadcaster: broadcaster.address, recovery: recovery.address, timeLockPeriodSec: TIMELOCK_SEC, index: 0n };
  const predicted = BasicFactory.computeCloneAddress(mint.factory, mint.implementation, { deployer: owner.address, initialOwner: owner.address, index: 0n });
  if (await factory.isClone(predicted)) {
    state.account = await assertOwnedAccount(client, predicted, owner.address);
    save();
    log(`account: already minted at ${state.account}`);
    return;
  }
  const res = await factory.cloneBloxDeterministic(params, { from: owner.address, gas: basicFactorySendGasLimit(network), simulationMode: 'warn-only' });
  const receipt = await res.wait();
  const cloned = factory.cloneAddressFromReceipt(receipt);
  if (!cloned) throw new Error(`mint tx ${res.hash} carried no BloxCloned log`);
  state.account = await assertOwnedAccount(client, cloned, owner.address);
  mark('mint', { tx: res.hash as Hex, account: state.account });
  log(`account: minted ${state.account}  ${link(res.hash as Hex)}`);
}

async function deposit() {
  if (done('deposit')) return;
  const t = state.tokens!;
  const abi = [{ type: 'function', name: 'mint', inputs: [{ type: 'address' }, { type: 'uint256' }], outputs: [], stateMutability: 'nonpayable' }] as const;
  const a = await ownerWallet.writeContract({ account: owner, chain, address: t.pusd!.address, abi, functionName: 'mint', args: [state.account!, parseUnits('250000', 6)] });
  await client.waitForTransactionReceipt({ hash: a });
  const b = await ownerWallet.writeContract({ account: owner, chain, address: t.prisk!.address, abi, functionName: 'mint', args: [state.account!, parseUnits('1000', 18)] });
  await client.waitForTransactionReceipt({ hash: b });
  mark('deposit', { tx: a, pusd: '250000', prisk: '1000', priskTx: b });
  log(`deposit: 250,000 pUSD and 1,000 pRISK into the treasury  ${link(a)}`);
}

async function whitelist() {
  if (done('whitelist')) return;
  const account = state.account!;
  const actions = [{ actionType: GuardConfigActionType.ADD_TARGET_TO_WHITELIST, data: encodeAddTargetToWhitelist(client, guardDefs, EngineBlox.ERC20_TRANSFER_SELECTOR, state.tokens!.pusd!.address) }];
  const signed = await signAs(owner.address, keysFile.keys.owner, account, {
    handlerSelector: GC_SEL.GUARD_CONFIG_BATCH_META_SELECTOR as Hex,
    operationType: GC_OP.CONTROLLER_CONFIG_BATCH as Hex,
    executionSelector: GC_SEL.GUARD_CONFIG_BATCH_EXECUTE_SELECTOR as Hex,
    executionParams: guardConfigBatchExecutionParams(client, guardDefs, actions),
    target: account,
    gasLimit: GAS_ENVELOPE.guardConfigBatch,
  });
  const res = await new GuardController(client, broadcasterWallet, account, chain).guardConfigBatchRequestAndApprove(signed, { from: broadcaster.address, gas: GAS_ENVELOPE.guardConfigBatch, simulationMode: 'warn-only' });
  const receipt = await res.wait();
  const o = await innerOutcome(account, receipt.logs);
  if (o.status !== TxStatus.COMPLETED) throw new Error(`whitelist batch ${res.hash}: inner status ${o.name}`);
  mark('whitelist', { tx: res.hash as Hex, token: state.tokens!.pusd!.address, selector: EngineBlox.ERC20_TRANSFER_SELECTOR });
  log(`policy: pUSD whitelisted for transfer(address,uint256)  ${link(res.hash as Hex)}`);
}

async function roleBatch(name: string, actions: { actionType: RoleConfigActionType; data: Hex }[]) {
  const account = state.account!;
  const signed = await signAs(owner.address, keysFile.keys.owner, account, {
    handlerSelector: RBAC_SEL.ROLE_CONFIG_BATCH_META_SELECTOR as Hex,
    operationType: RBAC_OP.ROLE_CONFIG_BATCH as Hex,
    executionSelector: RBAC_SEL.ROLE_CONFIG_BATCH_EXECUTE_SELECTOR as Hex,
    executionParams: roleConfigBatchExecutionParams(client, rbacDefs, actions),
    target: account,
    gasLimit: ROLE_BATCH_GAS,
  });
  const res = await new RuntimeRBAC(client, broadcasterWallet, account, chain).roleConfigBatchRequestAndApprove(signed, { from: broadcaster.address, gas: ROLE_BATCH_GAS + 500_000n, simulationMode: 'warn-only' });
  const receipt = await res.wait();
  const o = await innerOutcome(account, receipt.logs);
  if (o.status !== TxStatus.COMPLETED) {
    const why = receipt.status === 'success' ? await innerError(account, o.txId) : await revertReason(res.hash as Hex);
    throw new Error(`${name} ${res.hash}: outer ${receipt.status}, gas ${receipt.gasUsed}/${ROLE_BATCH_GAS + 500_000n}, inner ${o.name}: ${why}`);
  }
  return res.hash as Hex;
}

const grant = (role: Hex, selector: Hex, action: TxAction, handlers: Hex[]) => ({
  actionType: RoleConfigActionType.ADD_FUNCTION_TO_ROLE,
  data: encodeAddFunctionToRole(client, rbacDefs, role, { functionSelector: selector, grantedActionsBitmap: getBitValue(createBitmapFromActions([action])), handlerForSelectors: handlers }),
});

async function roles() {
  const handler = GC_SEL.REQUEST_AND_APPROVE_EXECUTION_SELECTOR as Hex;
  const transfer = EngineBlox.ERC20_TRANSFER_SELECTOR as Hex;
  if (!done('agentRole')) {
    const hash = await roleBatch('agent role batch', [
      { actionType: RoleConfigActionType.CREATE_ROLE, data: encodeCreateRole(client, rbacDefs, AGENT_ROLE_NAME, 1n) },
      { actionType: RoleConfigActionType.ADD_WALLET, data: encodeAddWallet(client, rbacDefs, AGENT_ROLE, agent.address) },
      grant(AGENT_ROLE, handler, TxAction.SIGN_META_REQUEST_AND_APPROVE, [handler]),
      grant(AGENT_ROLE, transfer, TxAction.SIGN_META_REQUEST_AND_APPROVE, [handler]),
      grant(EngineBlox.BROADCASTER_ROLE as Hex, transfer, TxAction.EXECUTE_META_REQUEST_AND_APPROVE, [handler]),
    ]);
    state.agentRole = { name: AGENT_ROLE_NAME, hash: AGENT_ROLE };
    mark('agentRole', { tx: hash, role: AGENT_ROLE_NAME, wallet: agent.address, grants: ['SIGN_META_REQUEST_AND_APPROVE on requestAndApproveExecution', 'SIGN_META_REQUEST_AND_APPROVE on transfer(address,uint256)', 'broadcaster: EXECUTE_META_REQUEST_AND_APPROVE on transfer(address,uint256)'] });
    log(`roles: ${AGENT_ROLE_NAME} created for ${agent.address}, may sign transfers only  ${link(hash)}`);
  }
}

/** The agent (or another key) asks the treasury to move `amount` of `token` to the desk. */
async function agentTransfer(label: string, signer: { address: Address; key: Hex }, token: Address, amount: bigint) {
  const account = state.account!;
  const signed = await signAs(signer.address, signer.key, account, {
    handlerSelector: GC_SEL.REQUEST_AND_APPROVE_EXECUTION_SELECTOR as Hex,
    operationType: ERC20_TRANSFER_OP,
    executionSelector: EngineBlox.ERC20_TRANSFER_SELECTOR as Hex,
    executionParams: encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [DESK, amount]),
    target: token,
    gasLimit: 120_000n,
  });
  const guard = new GuardController(client, broadcasterWallet, account, chain);
  // No simulation: a refused action should still land on-chain, so anyone can see the refusal.
  const res = await guard.requestAndApproveExecution(signed, { from: broadcaster.address, gas: TRANSFER_GAS, simulationMode: 'skip' });
  const receipt = await client.waitForTransactionReceipt({ hash: res.hash as Hex });
  const outer = receipt.status;
  const inner = outer === 'success' ? await innerOutcome(account, receipt.logs) : { txId: null, status: null, name: 'reverted' };
  const reason = outer === 'success' ? (inner.status === TxStatus.COMPLETED ? null : inner.name) : await revertReason(res.hash as Hex);
  log(`${label}: ${outer === 'success' && inner.status === TxStatus.COMPLETED ? 'COMPLETED' : `REFUSED (${reason})`}  ${link(res.hash as Hex)}`);
  return { tx: res.hash as Hex, outer, inner: inner.name, reason };
}

async function demo() {
  const t = state.tokens!;
  if (!done('allowed')) {
    const r = await agentTransfer('allowed: agent moves 25,000 pUSD to the desk', { address: agent.address, key: agentKey }, t.pusd!.address, parseUnits('25000', 6));
    if (r.reason) throw new Error(`the allowed transfer was refused: ${r.reason}`);
    mark('allowed', { ...r, signer: agent.address, token: t.pusd!.address, amount: '25000 pUSD', to: DESK, why: 'PIT_BOSS_AGENT may sign transfers, and pUSD is whitelisted' });
  }
  if (!done('refusedToken')) {
    const r = await agentTransfer('refused: agent tries to move 100 pRISK', { address: agent.address, key: agentKey }, t.prisk!.address, parseUnits('100', 18));
    if (!r.reason) throw new Error('the non-whitelisted transfer went through; the policy is wrong');
    mark('refusedToken', { ...r, signer: agent.address, token: t.prisk!.address, amount: '100 pRISK', to: DESK, why: 'pRISK is not on the whitelist' });
  }
  if (!done('refusedSigner')) {
    const outsiderKey = generatePrivateKey();
    const outsider = privateKeyToAccount(outsiderKey);
    const r = await agentTransfer('refused: a key with no role tries to move 100 pUSD', { address: outsider.address, key: outsiderKey }, t.pusd!.address, parseUnits('100', 6));
    if (!r.reason) throw new Error('a key with no role moved funds; the policy is wrong');
    mark('refusedSigner', { ...r, signer: outsider.address, token: t.pusd!.address, amount: '100 pUSD', to: DESK, why: 'the signer holds no role on the account' });
  }
}

async function balances() {
  const t = state.tokens!;
  const read = (token: Address, who: Address) => client.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [who] });
  const [tp, tr, dp] = await Promise.all([read(t.pusd!.address, state.account!), read(t.prisk!.address, state.account!), read(t.pusd!.address, DESK)]);
  log(`balances: treasury ${formatUnits(tp, 6)} pUSD, ${formatUnits(tr, 18)} pRISK; desk ${formatUnits(dp, 6)} pUSD`);
}

async function main() {
  Object.assign(state, {
    network: 'base-sepolia',
    chainId: CHAIN_ID,
    explorer,
    factory: mint.factory,
    implementation: mint.implementation,
    owner: owner.address,
    broadcaster: broadcaster.address,
    recovery: recovery.address,
    agent: agent.address,
    desk: DESK,
  });
  log(`Bloxchain on ${network.network} (chain ${network.chainId}); factory ${mint.factory}, implementation ${mint.implementation}`);
  log(`RPC ${RPC.includes('127.0.0.1') ? 'local fork' : RPC}; state ${STATE_PATH}`);
  await ensureGas();
  await deployTokens();
  await mintAccount();
  await deposit();
  await whitelist();
  await roles();
  await demo();
  await balances();
  save();
  log('done');
}

main().catch((err) => {
  console.error(`\nfailed: ${err instanceof Error ? err.message : inspect(err, { depth: 5 })}`);
  process.exitCode = 1;
});
