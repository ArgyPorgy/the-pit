import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { generateKeyPair, type KeyPair } from '@pit/core';

/** Loads .env (if present) without overriding real environment variables. */
function loadDotEnv(path: string) {
  if (!existsSync(path)) return;
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!m || line.trimStart().startsWith('#')) continue;
    const [, k, raw] = m;
    // Unquoted values may carry a trailing "  # comment"; quoted values are taken literally.
    const value = /^['"]/.test(raw!) ? raw!.trim().replace(/^(['"])(.*)\1$/, '$2') : raw!.replace(/\s+#.*$/, '').trim();
    if (process.env[k!] === undefined) process.env[k!] = value;
  }
}

const ROOT = resolve(import.meta.dirname, '../../..');
loadDotEnv(resolve(ROOT, '.env'));

// On Render the app's own files are rebuilt on every deploy; only a mounted disk survives. When a disk
// is mounted at Render's usual path and DATA_DIR isn't set, keep the data there.
const RENDER_DISK = '/var/data';
const defaultDataDir = process.env.RENDER && existsSync(RENDER_DISK) ? RENDER_DISK : resolve(ROOT, '.data');

const bool = z
  .string()
  .optional()
  .transform((v) => v === '1' || v === 'true' || v === 'yes');
const optAddr = z
  .string()
  .regex(/^0x[0-9a-fA-F]{40}$/, 'must be a 0x-prefixed 20-byte address')
  .optional();
const optKey = z
  .string()
  .regex(/^0x[0-9a-fA-F]{64}$/, 'must be a 0x-prefixed 32-byte private key')
  .optional();

const Env = z.object({
  PORT: z.coerce.number().int().default(8787),
  HOST: z.string().default('127.0.0.1'),
  PUBLIC_URL: z.string().url().optional(),
  DATA_DIR: z.string().default(defaultDataDir),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
  NODE_ENV: z.string().optional(),

  // Market data: Hyperliquid's public API. Read-only, no key.
  HL_API_URL: z.string().url().default('https://api.hyperliquid.xyz'),
  MARKETS: z.string().default('BTC,ETH,SOL,HYPE,XRP,DOGE,SUI,BNB'),

  // Agents
  AGENT_START_EQUITY: z.coerce.number().positive().default(100_000),
  // The challenge: a user agent fails at this loss and passes at this gain, both in percent of its
  // starting balance. Entering costs CHALLENGE_FEE_USD, paid over x402 when payments are on (0 = free).
  CHALLENGE_MAX_LOSS_PCT: z.coerce.number().positive().max(100).default(3),
  CHALLENGE_TARGET_PCT: z.coerce.number().positive().default(9),
  CHALLENGE_FEE_USD: z.coerce.number().min(0).default(10),
  // Passing pays this many pUSD from Pit Boss's Bloxchain treasury to the agent's owner (0 = no reward).
  CHALLENGE_REWARD_PUSD: z.coerce.number().min(0).default(1), // in the treasury's deposit token (real USDC on Base)
  // Pit Boss's governed treasury on Base mainnet. The agent key signs requests (its role may only ask
  // for transfers); the broadcaster key submits them and pays gas. Neither can change the policy.
  BLOX_RPC: z.string().url().default('https://mainnet.base.org'),
  BLOX_AGENT_KEY: z.string().regex(/^0x[0-9a-fA-F]{64}$/).optional(),
  BLOX_BROADCASTER_KEY: z.string().regex(/^0x[0-9a-fA-F]{64}$/).optional(),
  // Every agent thinks on this fixed cadence (and when its creator messages it).
  AGENT_INTERVAL_MIN: z.coerce.number().int().min(5).max(240).default(30),
  AGENT_MAX_STEPS: z.coerce.number().int().min(2).max(20).default(8),
  AGENT_MAX_LEVERAGE: z.coerce.number().int().min(1).max(50).default(10),
  AGENT_CONCURRENCY: z.coerce.number().int().min(1).max(32).default(4),
  MAX_AGENTS_PER_OWNER: z.coerce.number().int().min(1).max(100).default(5),
  LLM_TIMEOUT_MS: z.coerce.number().int().min(5_000).max(300_000).default(120_000),
  // Models come from OpenRouter. OPENROUTER_API_KEY is the shared key: agents created without their
  // own key think on it, limited to inexpensive models and to the daily budgets below.
  OPENROUTER_BASE_URL: z.string().url().default('https://openrouter.ai/api/v1'),
  OPENROUTER_API_KEY: z.string().optional(),
  HOUSE_DEFAULT_MODEL: z.string().default('anthropic/claude-haiku-5.5'),
  HOUSE_MAX_INPUT_PER_M: z.coerce.number().positive().default(1),
  HOUSE_MAX_OUTPUT_PER_M: z.coerce.number().positive().default(5),
  HOUSE_DAILY_BUDGET_USD: z.coerce.number().nonnegative().default(2),
  HOUSE_AGENT_DAILY_USD: z.coerce.number().nonnegative().default(0.25),
  HOUSE_MAX_AGENTS: z.coerce.number().int().min(0).max(500).default(25),

  // The hedge fund agent, deployed by the operator.
  FUND_NAME: z.string().min(1).max(40).default('Pit Boss'),
  FUND_OWNER_ADDRESS: optAddr,
  // openrouter: the fund thinks on OPENROUTER_API_KEY. anthropic: on ANTHROPIC_API_KEY, directly.
  FUND_PROVIDER: z.enum(['openrouter', 'anthropic']).default('openrouter'),
  FUND_MODEL: z.string().optional(),
  ANTHROPIC_API_KEY: z.string().optional(),
  FUND_INTERVAL_MIN: z.coerce.number().int().min(5).max(240).default(30),
  FUND_DAILY_BUDGET_USD: z.coerce.number().nonnegative().default(1.5),
  // Real money on Hyperliquid. Off unless every line below is set and LIVE_CONFIRM is spelled exactly.
  FUND_LIVE: bool,
  FUND_LIVE_CONFIRM: z.string().optional(),
  HL_NETWORK: z.enum(['mainnet', 'testnet']).default('mainnet'),
  HL_ACCOUNT_ADDRESS: optAddr,
  HL_API_WALLET_KEY: optKey,
  FUND_MAX_ORDER_USD: z.coerce.number().positive().default(50),
  FUND_MAX_GROSS_USD: z.coerce.number().positive().default(200),
  FUND_DAILY_LOSS_USD: z.coerce.number().positive().default(25),
  FUND_MAX_LEVERAGE: z.coerce.number().int().min(1).max(20).default(3),

  // Hedera: every agent, decision and fill is written to HCS.
  HEDERA_NETWORK: z.enum(['testnet', 'mainnet']).default('mainnet'),
  HEDERA_OPERATOR_ID: z.string().regex(/^\d+\.\d+\.\d+$/).optional(),
  HEDERA_OPERATOR_KEY: z.string().optional(),
  HCS_TOPIC_AGENTS: z.string().optional(),
  HCS_TOPIC_TRADES: z.string().optional(),
  HCS_TOPIC_DECISIONS: z.string().optional(),
  HCS_TOPIC_FUND: z.string().optional(),

  // x402 on Hedera (Blocky402): the fund's live signal is a paid endpoint.
  PAYMENT_NETWORK: z.enum(['off', 'hedera:testnet', 'hedera:mainnet', 'pit:local']).default('off'),
  FACILITATOR_URL: z.string().url().optional(),
  FACILITATOR_API_KEY: z.string().optional(),
  PAYMENT_ASSET: z.string().optional(),
  PAYMENT_ASSET_DECIMALS: z.coerce.number().int().min(0).max(18).optional(),
  PAYMENT_ASSET_USD_PRICE: z.coerce.number().positive().optional(),
  PAY_TO: z.string().optional(),
  SIGNAL_PRICE_USD: z.coerce.number().positive().max(100).default(0.01),
  // Pit Boss buys one input over x402 from another team's agent, paid from the Hedera account above.
  FUND_SIGNAL_URL: z.union([z.string().url(), z.literal('')]).default('https://usevouch.fly.dev/v1/signal'),
  FUND_SIGNAL_MAX_USD: z.coerce.number().positive().max(1).default(0.01),
  FUND_SIGNAL_DAILY_USD: z.coerce.number().nonnegative().max(20).default(0.25),
  FUND_SIGNAL_CACHE_MIN: z.coerce.number().int().min(1).max(1440).default(20),

  // ENS: offchain subnames <agent>.<ENS_PARENT_NAME> served through a CCIP-Read gateway.
  ENS_PARENT_NAME: z
    .string()
    .regex(/^([a-z0-9-]+\.)+eth$/)
    .optional(),
  ENS_CHAIN: z.enum(['mainnet', 'sepolia']).default('mainnet'),
  ENS_RESOLVER_ADDRESS: optAddr,
  ENS_SIGNER_KEY: optKey,

  NEWS_ENABLED: bool.default('true'),
  ADMIN_TOKEN: z.string().min(16).optional(),
  ALLOW_PRIVATE_URLS: bool,
  KILL_SWITCH: bool,
  APP_SECRET: z
    .string()
    .regex(/^[0-9a-f]{64}$/, 'must be 32 bytes of hex')
    .optional(),
});

const parsed = Env.safeParse(process.env);
if (!parsed.success) {
  console.error('Invalid configuration:\n' + parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n'));
  process.exit(1);
}
const env = parsed.data;
mkdirSync(env.DATA_DIR, { recursive: true });

/**
 * Whether DATA_DIR survives a deploy. A mounted disk sits on a different device from the app's files;
 * on Render, a DATA_DIR on the app's own device is wiped by every deploy. Elsewhere it can't be told
 * from inside the process, so `persistent` is null.
 */
export function storageInfo() {
  const host = process.env.RENDER ? 'render' : null;
  let separateVolume = false;
  try {
    separateVolume = statSync(env.DATA_DIR).dev !== statSync(ROOT).dev;
  } catch {
    // unreadable: report it as not separate
  }
  const persistent = host ? separateVolume : null;
  return {
    dataDir: env.DATA_DIR,
    host,
    separateVolume,
    persistent,
    warning: persistent === false ? `DATA_DIR (${env.DATA_DIR}) is on the app's own filesystem, which every deploy wipes: attach a persistent disk and point DATA_DIR at its mount path.` : null,
  };
}

interface Secrets {
  appSecret: string;
  adminToken: string;
  ensSignerKey: string;
  deskWallet: KeyPair;
}

/** Secrets generated on first boot. Never logged. The file is created with mode 600. */
function loadOrCreateSecrets(): Secrets {
  const path = resolve(env.DATA_DIR, 'secrets.json');
  const existing = existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as Partial<Secrets>) : {};
  const s: Secrets = {
    appSecret: existing.appSecret ?? randomBytes(32).toString('hex'),
    adminToken: existing.adminToken ?? randomBytes(24).toString('hex'),
    ensSignerKey: existing.ensSignerKey ?? '0x' + randomBytes(32).toString('hex'),
    deskWallet: existing.deskWallet ?? generateKeyPair(),
  };
  if (JSON.stringify(existing) !== JSON.stringify(s)) writeFileSync(path, JSON.stringify(s, null, 2), { mode: 0o600 });
  return s;
}
const secrets = loadOrCreateSecrets();

const markets = [...new Set(env.MARKETS.split(',').map((s) => s.trim().toUpperCase()).filter(Boolean))];
const paymentsOn = env.PAYMENT_NETWORK !== 'off';
const isLocalPayments = env.PAYMENT_NETWORK === 'pit:local';
if (isLocalPayments && env.NODE_ENV !== 'test') {
  console.error('PAYMENT_NETWORK=pit:local is for tests only. Use hedera:testnet or hedera:mainnet, or off.');
  process.exit(1);
}

export const config = {
  ...env,
  FUND_MODEL: env.FUND_MODEL ?? (env.FUND_PROVIDER === 'anthropic' ? 'claude-opus-5-5' : 'anthropic/claude-opus-5.5'),
  root: ROOT,
  publicUrl: env.PUBLIC_URL ?? `http://${env.HOST === '0.0.0.0' ? '127.0.0.1' : env.HOST}:${env.PORT}`,
  markets,
  appSecret: env.APP_SECRET ?? secrets.appSecret,
  adminToken: env.ADMIN_TOKEN ?? secrets.adminToken,
  ensSignerKey: (env.ENS_SIGNER_KEY ?? secrets.ensSignerKey) as `0x${string}`,
  deskWallet: secrets.deskWallet,
  hedera: {
    enabled: !!(env.HEDERA_OPERATOR_ID && env.HEDERA_OPERATOR_KEY && env.HCS_TOPIC_AGENTS && env.HCS_TOPIC_TRADES && env.HCS_TOPIC_DECISIONS && env.HCS_TOPIC_FUND),
    topics: { agents: env.HCS_TOPIC_AGENTS, trades: env.HCS_TOPIC_TRADES, decisions: env.HCS_TOPIC_DECISIONS, fund: env.HCS_TOPIC_FUND },
  },
  payments: {
    enabled: paymentsOn,
    network: env.PAYMENT_NETWORK,
    local: isLocalPayments,
    asset: env.PAYMENT_ASSET ?? (isLocalPayments ? 'PUSD' : '0.0.0'),
    decimals: env.PAYMENT_ASSET_DECIMALS ?? (isLocalPayments ? 6 : 8),
    assetUsdPrice: env.PAYMENT_ASSET_USD_PRICE ?? 1,
    payTo: isLocalPayments ? secrets.deskWallet.publicKey : (env.PAY_TO ?? env.HEDERA_OPERATOR_ID ?? ''),
    facilitatorUrl: env.FACILITATOR_URL ?? (env.PAYMENT_NETWORK === 'hedera:mainnet' ? 'https://api.blocky402.com' : 'https://api.testnet.blocky402.com'),
  },
  fees: { takerRate: 0.00045, makerRate: 0.00015 },
};

export type Config = typeof config;

/** Why the fund may not trade real money, or null when every live-mode guard passes. */
export function liveBlocker(): string | null {
  if (!config.FUND_LIVE) return 'FUND_LIVE is off';
  if (config.FUND_LIVE_CONFIRM !== 'I_UNDERSTAND_THIS_USES_REAL_FUNDS') return 'FUND_LIVE_CONFIRM is not I_UNDERSTAND_THIS_USES_REAL_FUNDS';
  if (!config.HL_ACCOUNT_ADDRESS || !config.HL_API_WALLET_KEY) return 'live mode needs HL_ACCOUNT_ADDRESS and HL_API_WALLET_KEY';
  if (!config.FUND_OWNER_ADDRESS) return 'live mode needs FUND_OWNER_ADDRESS';
  return null;
}

/** Why the fund agent cannot think, or null. */
export function fundLlmBlocker(): string | null {
  if (config.FUND_PROVIDER === 'anthropic' && !config.ANTHROPIC_API_KEY) return 'set ANTHROPIC_API_KEY (or FUND_PROVIDER=openrouter with OPENROUTER_API_KEY)';
  if (config.FUND_PROVIDER === 'openrouter' && !config.OPENROUTER_API_KEY) return 'set OPENROUTER_API_KEY';
  return null;
}
