/**
 * Creates the four Hedera Consensus Service topics The Pit writes to, and prints the lines to put
 * in .env. Safe to re-run: topics already set in the environment are skipped.
 *
 *   HEDERA_NETWORK=testnet HEDERA_OPERATOR_ID=0.0.x HEDERA_OPERATOR_KEY=... pnpm hedera:setup
 *
 *   agents     every agent's registration, mandate hash and changes (paused, resumed, deleted)
 *   trades     every fill (paper and live) and an hourly equity mark per agent
 *   decisions  every agent decision cycle: its note, the trades it made, a hash of its tool calls
 *   fund       the house fund's decisions, configuration changes and x402 signal sales
 *
 * No admin key on any topic, so nobody (us included) can delete one or change its keys. Each topic
 * has a submit key (the operator's public key), so only the server can post to it. Every message
 * also names the previous message's hash, so the record is a verifiable chain.
 *
 * Creating a topic costs about $0.01 in HBAR. On mainnet the script refuses to run unless
 * CONFIRM_MAINNET=yes is set, because it spends real funds from the operator account.
 */
import { Client, PrivateKey, TopicCreateTransaction } from '@hashgraph/sdk';

const STREAMS = ['agents', 'trades', 'decisions', 'fund'] as const;
type Stream = (typeof STREAMS)[number];
const ENV_KEY: Record<Stream, string> = {
  agents: 'HCS_TOPIC_AGENTS',
  trades: 'HCS_TOPIC_TRADES',
  decisions: 'HCS_TOPIC_DECISIONS',
  fund: 'HCS_TOPIC_FUND',
};

function fail(msg: string): never {
  console.error(`hedera-setup: ${msg}`);
  process.exit(1);
}

function parseKey(raw: string): PrivateKey {
  const k = raw.trim();
  if (k.startsWith('302')) return PrivateKey.fromStringDer(k);
  if (k.startsWith('0x')) return PrivateKey.fromStringECDSA(k.slice(2));
  return PrivateKey.fromStringED25519(k);
}

async function main() {
  const network = (process.env.HEDERA_NETWORK ?? 'testnet') as 'testnet' | 'mainnet';
  if (network !== 'testnet' && network !== 'mainnet') fail('HEDERA_NETWORK must be testnet or mainnet');
  const operatorId = process.env.HEDERA_OPERATOR_ID;
  const operatorKey = process.env.HEDERA_OPERATOR_KEY;
  if (!operatorId || !/^\d+\.\d+\.\d+$/.test(operatorId)) fail('set HEDERA_OPERATOR_ID (0.0.x)');
  if (!operatorKey) fail('set HEDERA_OPERATOR_KEY (DER, hex ED25519 or 0x-prefixed ECDSA)');
  if (network === 'mainnet' && process.env.CONFIRM_MAINNET !== 'yes') fail('this creates topics on mainnet and spends HBAR; set CONFIRM_MAINNET=yes to proceed');

  let key: PrivateKey;
  try {
    key = parseKey(operatorKey);
  } catch {
    fail('HEDERA_OPERATOR_KEY could not be parsed'); // never echo the key itself
  }

  const client = network === 'mainnet' ? Client.forMainnet() : Client.forTestnet();
  client.setOperator(operatorId, key);

  const out: string[] = [];
  try {
    for (const stream of STREAMS) {
      const existing = process.env[ENV_KEY[stream]];
      if (existing) {
        console.log(`${stream.padEnd(12)} already set: ${existing}`);
        out.push(`${ENV_KEY[stream]}=${existing}`);
        continue;
      }
      const tx = new TopicCreateTransaction().setTopicMemo(`the-pit:${stream}:v2`).setSubmitKey(key.publicKey);
      const resp = await tx.execute(client);
      const receipt = await resp.getReceipt(client);
      const topic = receipt.topicId?.toString();
      if (!topic) fail(`no topic id returned for ${stream}`);
      console.log(`${stream.padEnd(12)} created:     ${topic}  https://hashscan.io/${network}/topic/${topic}`);
      out.push(`${ENV_KEY[stream]}=${topic}`);
    }
  } finally {
    client.close();
  }

  console.log('\nAdd these to .env and restart the server. Pending records publish oldest first:\n');
  console.log(`HEDERA_NETWORK=${network}\n${out.join('\n')}`);
}

main().catch((err) => fail(err instanceof Error ? err.message : String(err)));
