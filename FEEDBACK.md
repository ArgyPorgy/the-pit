# Bloxchain builder feedback

From building The Pit's governed treasury (`apps/server/scripts/bloxchain-treasury.ts`) with
`@bloxchain/sdk@2.0.2` and `@bloxchain/contracts@2.0.0`, rehearsed on Base Sepolia and live on
Base mainnet (account `0x8d0d12643340D51F8e1c926B09c438e87A427Be7`, real USDC), December 2026.

What we built: a BasicAccount minted from the official BasicFactory that holds deposits for Pit
Boss, our AI fund manager. A custom role, `PIT_BOSS_AGENT`, holds one wallet (the agent's key) and
may sign one thing, an ERC-20 transfer request. Only the deposit token is whitelisted. The
broadcaster submits and pays gas; the owner keeps config, roles, recovery and the 24-hour time lock.
We prove it with three transactions: an allowed transfer (COMPLETED), a non-whitelisted token
(`TargetNotWhitelisted`) and a signer with no role (`SignerNotAuthorized`).

The app depends on it: every payout The Pit makes (challenge rewards, and transfers the fund's
owner asks for) is signed by the agent key on the server and submitted through this account, which
decides. The server holds no owner or recovery key.

## What worked well

- **The official addresses file.** `resolveOfficialNetwork` + `assertNetworkIsOfficial` +
  `getOfficialBasicMint` made it impossible to point at the wrong factory, and the same addresses on
  every network meant nothing to look up per chain.
- **Deterministic clones.** `BasicFactory.computeCloneAddress` let the script find its own account
  on a re-run instead of minting a second one, so the whole setup is idempotent.
- **The meta-transaction split.** The agent signs, the broadcaster pays, and neither can do the
  other's job. This is exactly the shape an AI agent needs: its key can't spend gas or touch config,
  and every request is checked by the account itself.
- **Refusals land on-chain.** With `simulationMode: 'skip'` a refused request still mines, so a
  judge or a user can open BaseScan and see the account say no, with a named error.
- **Everything is exported from the package root.** Every name the reference provisioner imports
  from repo paths is available from `@bloxchain/sdk` itself.

## Where we lost time

1. **`GAS_ENVELOPE.roleConfigBatch` is too small for a real role setup.** One batch of
   `CREATE_ROLE` + `ADD_WALLET` + three `ADD_FUNCTION_TO_ROLE` used 1,939,945 of the 2,000,000
   envelope and reverted out of gas, with no revert data. 8M worked. A per-action figure, or an
   envelope helper that scales with the batch, would have saved a debugging round.
2. **No gas envelope for `requestAndApproveExecution`.** We guessed 400k for a governed ERC-20
   transfer; it ran out inside EngineBlox right after `ecrecover`, again with no revert data, so it
   looked like a policy failure. It needs more. A `GAS_ENVELOPE.requestAndApproveExecution` entry
   would make this obvious.
3. **Custom roles need a handler grant, and the npm README doesn't say so.** The reference
   provisioner only grants on `transfer(address,uint256)` for the built-in OWNER and BROADCASTER
   roles. For a new role we also had to grant `SIGN_META_REQUEST_AND_APPROVE` on
   `requestAndApproveExecution` itself (self-referenced handler). We found that pattern in
   `scripts/sanity-sdk/runtime-rbac`, not in the docs. A short "give an agent its own role" recipe
   would help every agent builder.
4. **The no-role error is `SignerNotAuthorized`, not `NoPermission`.** The docs and the provisioner's
   comments talk about `NoPermission(caller)`. For a meta-transaction signed by a key with no role,
   the account reverts `SignerNotAuthorized(address)`. Both are right in context; listing which
   error each gate raises would help people test the right thing.
5. **Decoding refusals takes the EngineBlox ABI.** viem reports `custom error 0x1fe7e0ac` until you
   decode it against `EngineBlox.abi.json`. A `decodeBloxError(data)` helper in the SDK would turn
   that into `TargetNotWhitelisted(token, selector)` in one call.
6. **The mint's 16.7M gas limit matters on a fork.** `basicFactorySendGasLimit` sends the EIP-7825
   cap. On Base Sepolia at 0.006 gwei that's nothing, but on an Anvil fork (default base fee) the
   balance check of `gasLimit × fee` failed with "insufficient funds" while the account held 0.015
   ETH. Worth a line in the docs for people testing on forks.

7. **Running it from a server needs its own queue.** Requests from one broadcaster share a nonce,
   so two payouts at once collide. We serialise them in-process; an SDK note (or a helper that
   queues per broadcaster) would save the next team that bug.

## Suggestions

- A first-class "agent role" helper: `createAgentRole(account, { name, wallet, selectors, targets })`
  that emits the create, add-wallet, handler and execution grants in one batch with a correct gas
  limit. That is the thing every agentic app on Bloxchain will write.
- Spending limits per role (amount per period) would make the agent story complete: today the
  whitelist gates which token, not how much.
