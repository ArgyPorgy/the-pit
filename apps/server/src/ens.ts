import { type Hex, decodeFunctionData, encodeAbiParameters, encodeFunctionResult, encodePacked, isAddress, isHex, keccak256, parseAbi, toHex } from 'viem';
import { privateKeyToAccount, sign } from 'viem/accounts';
import type { Db } from './db';
import type { Weights } from './weights';
import type { AgentRow } from './tools';
import { config } from './config';
import { HttpError, badRequest } from './util';

const SERVICE_ABI = parseAbi(['function resolve(bytes name, bytes data) view returns (bytes result, uint64 expires, bytes sig)']);
const RESOLVER_ABI = parseAbi([
  'function addr(bytes32 node) view returns (address)',
  'function addr(bytes32 node, uint256 coinType) view returns (bytes)',
  'function text(bytes32 node, string key) view returns (string)',
  'function contenthash(bytes32 node) view returns (bytes)',
]);

const TTL_SECONDS = 300;

/** Decodes a DNS wire-format name (ENSIP-10) into dotted form. */
export function decodeDnsName(hex: Hex): string {
  const b = Buffer.from(hex.slice(2), 'hex');
  const labels: string[] = [];
  let i = 0;
  while (i < b.length) {
    const len = b[i]!;
    if (len === 0) break;
    labels.push(b.subarray(i + 1, i + 1 + len).toString('utf8'));
    i += len + 1;
  }
  return labels.join('.').toLowerCase();
}

/** The signature hash the PitOffchainResolver contract checks (same scheme as ENS's reference offchain resolver). */
export function signatureHash(target: Hex, expires: bigint, request: Hex, result: Hex): Hex {
  return keccak256(encodePacked(['bytes2', 'address', 'uint64', 'bytes32', 'bytes32'], ['0x1900', target, expires, keccak256(request), keccak256(result)]));
}

/**
 * CCIP-Read gateway (EIP-3668) for agent names: every agent is `<slug>.<ENS_PARENT_NAME>` without
 * an on-chain transaction per agent. The parent name's resolver (contracts/src/PitOffchainResolver.sol)
 * sends wallets here; we answer with live records signed by the gateway key, and the contract checks
 * the signature before returning them.
 *
 * Records: addr = the agent's owner wallet; text url, description, and com.thepit.* (model, equity,
 * P&L, weight, strategy hash, status, the Hedera topic its trades are on).
 */
export class EnsGateway {
  private signer = privateKeyToAccount(config.ensSignerKey);

  constructor(
    private db: Db,
    private weights: Weights,
  ) {}

  get signerAddress() {
    return this.signer.address;
  }

  get enabled() {
    return !!config.ENS_PARENT_NAME;
  }

  info() {
    return {
      enabled: this.enabled,
      parent: config.ENS_PARENT_NAME ?? null,
      chain: config.ENS_CHAIN,
      resolver: config.ENS_RESOLVER_ADDRESS ?? null,
      signer: this.signer.address,
      gateway: `${config.publicUrl}/ens/{sender}/{data}.json`,
      appUrl: config.ENS_PARENT_NAME ? `https://${config.ENS_CHAIN === 'sepolia' ? 'sepolia.' : ''}app.ens.domains/${config.ENS_PARENT_NAME}` : null,
    };
  }

  /** Records for a name, or null when the name is not ours. Exported for the API and tests. */
  records(name: string): { addr: string | null; text: Record<string, string> } | null {
    const parent = config.ENS_PARENT_NAME;
    if (!parent) return null;
    if (name === parent) {
      return {
        addr: config.FUND_OWNER_ADDRESS ?? null,
        text: { url: config.publicUrl, description: 'The Pit: autonomous AI agents trading perps in public, every decision on Hedera.' },
      };
    }
    if (!name.endsWith(`.${parent}`)) return null;
    const label = name.slice(0, -parent.length - 1);
    if (label.includes('.')) return null;
    const a = this.db.get<AgentRow>("SELECT * FROM agents WHERE slug = ? AND status != 'deleted'", label);
    if (!a) return null;
    const row = this.weights.leaderboard().find((r) => r.id === a.id);
    const zero = '0x0000000000000000000000000000000000000000';
    return {
      addr: a.owner_address !== zero ? a.owner_address : null,
      text: {
        url: `${config.publicUrl}/agents/${a.slug}`,
        description: `${a.name}: ${a.kind === 'fund' ? 'house hedge fund' : 'AI trading agent'} on The Pit, running ${a.model}.`,
        'com.thepit.kind': a.kind,
        'com.thepit.model': a.model,
        'com.thepit.status': a.status,
        'com.thepit.equity': row ? row.equity.toFixed(2) : '',
        'com.thepit.pnl': row ? `${row.pnlPct.toFixed(2)}%` : '',
        'com.thepit.weight': row ? row.weight.toFixed(4) : '0',
        'com.thepit.strategyHash': a.strategy_hash,
        'com.thepit.hcsTopic': config.hedera.topics.trades ?? '',
        'com.thepit.hederaNetwork': config.HEDERA_NETWORK,
      },
    };
  }

  /** Answers one CCIP-Read request. `sender` is the resolver contract; `callData` is resolve(name, data). */
  async answer(senderRaw: string, callDataRaw: string): Promise<{ data: Hex }> {
    if (!this.enabled) throw new HttpError(404, 'ens_off', 'ENS names are not configured on this server');
    if (!isAddress(senderRaw)) throw badRequest('bad_sender', 'sender must be an address');
    const sender = senderRaw as Hex;
    if (config.ENS_RESOLVER_ADDRESS && sender.toLowerCase() !== config.ENS_RESOLVER_ADDRESS.toLowerCase()) throw badRequest('wrong_resolver', 'this gateway only answers its own resolver');
    const callData = (callDataRaw.endsWith('.json') ? callDataRaw.slice(0, -5) : callDataRaw) as Hex;
    if (!isHex(callData) || callData.length > 4096) throw badRequest('bad_data', 'data must be hex');
    const outer = decodeFunctionData({ abi: SERVICE_ABI, data: callData });
    const [dnsName, inner] = outer.args as [Hex, Hex];
    const name = decodeDnsName(dnsName);
    const recs = this.records(name);
    let result: Hex;
    const call = decodeFunctionData({ abi: RESOLVER_ABI, data: inner });
    const zero = '0x0000000000000000000000000000000000000000';
    switch (call.functionName) {
      case 'addr':
        if (call.args.length === 1) result = encodeFunctionResult({ abi: RESOLVER_ABI, functionName: 'addr', args: [(call.args as [Hex])[0]], result: (recs?.addr ?? zero) as Hex } as never);
        else {
          const coinType = (call.args as [Hex, bigint])[1];
          // ENSIP-11: coin type 60 is Ethereum; EVM chains use 0x80000000 | chainId and share the address.
          const evm = coinType === 60n || (coinType & 0x80000000n) !== 0n;
          result = encodeAbiParameters([{ type: 'bytes' }], [evm && recs?.addr ? (recs.addr as Hex) : '0x']);
        }
        break;
      case 'text':
        result = encodeAbiParameters([{ type: 'string' }], [recs?.text[(call.args as [Hex, string])[1]] ?? '']);
        break;
      case 'contenthash':
        result = encodeAbiParameters([{ type: 'bytes' }], ['0x']);
        break;
      default:
        throw badRequest('unsupported', 'unsupported resolver function');
    }
    const expires = BigInt(Math.floor(Date.now() / 1000) + TTL_SECONDS);
    const sig = await sign({ hash: signatureHash(sender, expires, callData, result), privateKey: config.ensSignerKey, to: 'hex' });
    return { data: encodeAbiParameters([{ type: 'bytes' }, { type: 'uint64' }, { type: 'bytes' }], [result, expires, sig]) };
  }
}

export { toHex };
