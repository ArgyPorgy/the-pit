import { canonicalJson } from '@pit/core';
import type { Db } from './db';
import { config } from './config';
import { sha256 } from './crypto';
import { bus, logger, now } from './util';

const log = logger('hcs');

export const TOPICS = ['agents', 'trades', 'decisions', 'fund'] as const;
export type TopicKey = (typeof TOPICS)[number];
const GENESIS = '0'.repeat(64);

type HederaSdk = typeof import('@hashgraph/sdk');

export function parseHederaKey(sdk: HederaSdk, key: string) {
  const k = key.trim();
  if (k.startsWith('302')) return sdk.PrivateKey.fromStringDer(k);
  if (k.startsWith('0x')) return sdk.PrivateKey.fromStringECDSA(k.slice(2));
  return sdk.PrivateKey.fromStringED25519(k);
}

export interface HcsRow {
  id: number;
  topic_key: TopicKey;
  ref_type: string;
  ref_id: string;
  payload: string;
  hash: string;
  prev_hash: string;
  status: 'pending' | 'sent' | 'failed';
  attempts: number;
  error: string | null;
  topic_id: string | null;
  seq: number | null;
  tx_id: string | null;
  created_at: number;
  sent_at: number | null;
}

/**
 * Hedera Consensus Service outbox. Every agent registration, decision and fill is written here in
 * the same SQLite transaction as the event itself, then published to its HCS topic in order.
 *
 * Each message names the hash of the previous message on its topic, so the topic is a hash chain:
 * deleting, editing or reordering a record afterwards breaks the chain, and Hedera's consensus
 * timestamps prove when each record existed. Nobody, us included, can rewrite an agent's history.
 *
 * Until Hedera is configured the chain is still built locally and messages wait as `pending`;
 * they are published, oldest first, as soon as an operator account and topics are set.
 */
export class Hcs {
  private client: Promise<{ sdk: HederaSdk; client: InstanceType<HederaSdk['Client']> }> | null = null;
  private backoffUntil = new Map<TopicKey, number>();
  private busy = false;

  constructor(private db: Db) {}

  get enabled() {
    return config.hedera.enabled;
  }

  /** Appends a record to a topic's chain. Synchronous: call it inside the transaction it records. */
  enqueue(topic: TopicKey, refType: string, refId: string, data: Record<string, unknown>): { id: number; hash: string } {
    const last = this.db.get<{ hash: string; n: number }>(
      'SELECT hash, (SELECT COUNT(*) FROM hcs_messages WHERE topic_key = ?) AS n FROM hcs_messages WHERE topic_key = ? ORDER BY id DESC LIMIT 1',
      topic, topic,
    );
    const ts = now();
    const message = canonicalJson({ app: 'the-pit', v: 1, k: topic, n: (last?.n ?? 0) + 1, prev: last?.hash ?? GENESIS, t: refType, id: refId, ts, d: data });
    const hash = sha256(message);
    const r = this.db.run(
      `INSERT INTO hcs_messages(topic_key, ref_type, ref_id, payload, hash, prev_hash, status, created_at) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)`,
      topic, refType, refId, message, hash, last?.hash ?? GENESIS, ts,
    );
    return { id: Number(r.lastInsertRowid), hash };
  }

  private async getClient() {
    this.client ??= (async () => {
      const sdk = await import('@hashgraph/sdk');
      const client = config.HEDERA_NETWORK === 'mainnet' ? sdk.Client.forMainnet() : sdk.Client.forTestnet();
      client.setOperator(config.HEDERA_OPERATOR_ID!, parseHederaKey(sdk, config.HEDERA_OPERATOR_KEY!));
      return { sdk, client };
    })();
    try {
      return await this.client;
    } catch (err) {
      this.client = null;
      throw err;
    }
  }

  /** Publishes pending messages, oldest first per topic. A topic stops at its first failure so order is kept. */
  async flush(maxPerTopic = 30) {
    if (!this.enabled || this.busy) return;
    this.busy = true;
    try {
      for (const topic of TOPICS) {
        if ((this.backoffUntil.get(topic) ?? 0) > now()) continue;
        const topicId = config.hedera.topics[topic]!;
        const pending = this.db.all<HcsRow>("SELECT * FROM hcs_messages WHERE topic_key = ? AND status != 'sent' ORDER BY id LIMIT ?", topic, maxPerTopic);
        for (const m of pending) {
          try {
            const { sdk, client } = await this.getClient();
            const resp = await new sdk.TopicMessageSubmitTransaction({ topicId, message: m.payload }).execute(client);
            const receipt = await resp.getReceipt(client);
            const seq = Number(receipt.topicSequenceNumber?.toString() ?? 0);
            this.db.run("UPDATE hcs_messages SET status = 'sent', topic_id = ?, seq = ?, tx_id = ?, sent_at = ?, error = NULL, attempts = attempts + 1 WHERE id = ?", topicId, seq, resp.transactionId.toString(), now(), m.id);
            this.backoffUntil.delete(topic);
            bus.publish({ type: 'hcs', data: { id: m.id, topic, topicId, seq, refType: m.ref_type, refId: m.ref_id, url: this.explorerUrl(topicId, seq) } });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            this.db.run("UPDATE hcs_messages SET status = 'failed', error = ?, attempts = attempts + 1 WHERE id = ?", msg.slice(0, 300), m.id);
            const wait = Math.min(120_000, 2_000 * 2 ** Math.min(6, m.attempts));
            this.backoffUntil.set(topic, now() + wait);
            if (m.attempts === 0 || m.attempts % 10 === 0) log.warn(`${topic} #${m.id} not published (attempt ${m.attempts + 1}), retrying in ${Math.round(wait / 1000)}s`, msg);
            break;
          }
        }
      }
    } finally {
      this.busy = false;
    }
  }

  explorerUrl(topicId: string, seq?: number | null) {
    const base = `https://hashscan.io/${config.HEDERA_NETWORK}/topic/${topicId}`;
    return seq ? `${base}?message=${seq}` : base;
  }

  mirrorUrl(topicId: string, seq: number) {
    return `https://${config.HEDERA_NETWORK === 'mainnet' ? 'mainnet-public' : 'testnet'}.mirrornode.hedera.com/api/v1/topics/${topicId}/messages/${seq}`;
  }

  view(m: HcsRow) {
    return {
      id: m.id,
      topic: m.topic_key,
      refType: m.ref_type,
      refId: m.ref_id,
      hash: m.hash,
      prevHash: m.prev_hash,
      status: m.status === 'sent' ? 'on_hedera' : this.enabled ? 'publishing' : 'local_only',
      topicId: m.topic_id,
      seq: m.seq,
      url: m.topic_id && m.seq ? this.explorerUrl(m.topic_id, m.seq) : null,
      mirrorUrl: m.topic_id && m.seq ? this.mirrorUrl(m.topic_id, m.seq) : null,
      createdAt: m.created_at,
      sentAt: m.sent_at,
    };
  }

  /** The HCS records for one entity, e.g. a fill or a decision. */
  forRef(refType: string, refId: string) {
    return this.db.all<HcsRow>('SELECT * FROM hcs_messages WHERE ref_type = ? AND ref_id = ? ORDER BY id', refType, refId).map((m) => this.view(m));
  }

  /** Index of HCS records by ref id for a set of entities (one query). */
  linksFor(refType: string, refIds: string[]): Map<string, ReturnType<Hcs['view']>> {
    const out = new Map<string, ReturnType<Hcs['view']>>();
    if (!refIds.length) return out;
    const rows = this.db.all<HcsRow>(`SELECT * FROM hcs_messages WHERE ref_type = ? AND ref_id IN (${refIds.map(() => '?').join(',')})`, refType, ...refIds);
    for (const r of rows) out.set(r.ref_id, this.view(r));
    return out;
  }

  recent(limit = 50, topic?: TopicKey) {
    const rows = topic
      ? this.db.all<HcsRow>('SELECT * FROM hcs_messages WHERE topic_key = ? ORDER BY id DESC LIMIT ?', topic, limit)
      : this.db.all<HcsRow>('SELECT * FROM hcs_messages ORDER BY id DESC LIMIT ?', limit);
    return rows.map((m) => ({ ...this.view(m), payload: JSON.parse(m.payload) as unknown }));
  }

  message(id: number) {
    const m = this.db.get<HcsRow>('SELECT * FROM hcs_messages WHERE id = ?', id);
    return m ? { ...this.view(m), payload: m.payload } : null;
  }

  stats() {
    const rows = this.db.all<{ topic_key: TopicKey; sent: number; total: number; last_error: string | null }>(
      `SELECT topic_key, SUM(status = 'sent') AS sent, COUNT(*) AS total,
              (SELECT error FROM hcs_messages h2 WHERE h2.topic_key = h.topic_key AND h2.status = 'failed' ORDER BY id DESC LIMIT 1) AS last_error
       FROM hcs_messages h GROUP BY topic_key`,
    );
    const by = new Map(rows.map((r) => [r.topic_key, r]));
    return {
      enabled: this.enabled,
      network: config.HEDERA_NETWORK,
      topics: TOPICS.map((t) => {
        const r = by.get(t);
        const id = config.hedera.topics[t] ?? null;
        return { key: t, topicId: id, url: id ? this.explorerUrl(id) : null, sent: Number(r?.sent ?? 0), total: Number(r?.total ?? 0), pending: Number(r?.total ?? 0) - Number(r?.sent ?? 0), lastError: r?.last_error ?? null };
      }),
    };
  }

  /** Re-derives a topic's hash chain from the stored messages. Any edit, deletion or reordering shows up here. */
  verifyChain(topic: TopicKey): { ok: boolean; count: number; brokenAt: number | null } {
    let prev = GENESIS;
    let n = 0;
    for (const m of this.db.all<HcsRow>('SELECT * FROM hcs_messages WHERE topic_key = ? ORDER BY id', topic)) {
      n++;
      const parsed = JSON.parse(m.payload) as { prev: string; n: number };
      if (sha256(m.payload) !== m.hash || m.prev_hash !== prev || parsed.prev !== prev || parsed.n !== n) return { ok: false, count: n, brokenAt: m.id };
      prev = m.hash;
    }
    return { ok: true, count: n, brokenAt: null };
  }

  close() {
    void this.client?.then((c) => c.client.close()).catch(() => undefined);
  }
}
