import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import cors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import { existsSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { z } from 'zod/v4';
import type { Db } from './db';
import type { MarketData } from './market';
import { INTERVALS, type Interval, UpstreamError } from './market';
import type { PaperEngine } from './paper';
import type { Agents } from './agents';
import type { Fund } from './fund';
import type { Weights } from './weights';
import type { Hcs, TopicKey } from './hcs';
import { TOPICS } from './hcs';
import { type ModelCatalog, houseEligible } from './llm';
import type { Auth } from './auth';
import type { EnsGateway } from './ens';
import type { Payments } from './payments';
import type { News } from './news';
import type { Treasury } from './treasury';
import { config, storageInfo } from './config';
import { challengeRules } from './challenge';
import { HttpError, RateLimiter, badRequest, bus, logger, newId, notFound, now, type BusEvent } from './util';
import { sig } from './indicators';
import { HEADER_PAYMENT_LEGACY, HEADER_PAYMENT_SIGNATURE } from '@pit/core';

const log = logger('api');

export interface Services {
  db: Db;
  market: MarketData;
  paper: PaperEngine;
  agents: Agents;
  fund: Fund;
  weights: Weights;
  hcs: Hcs;
  catalog: ModelCatalog;
  auth: Auth;
  ens: EnsGateway;
  payments: Payments | null;
  news: News;
  treasury: Treasury;
  startedAt: number;
}

const ipLimiter = new RateLimiter(900, 15);
const createLimiter = new RateLimiter(6, 6 / 3600);
// Unpaid create requests only validate and answer 402; they get their own, looser bucket.
const probeLimiter = new RateLimiter(30, 30 / 3600);
const chatLimiter = new RateLimiter(20, 20 / 600);
const authLimiter = new RateLimiter(30, 30 / 600);

const CreateBody = z.object({
  name: z.string().min(1).max(64),
  strategy: z.string().min(1).max(5000),
  strategyPublic: z.boolean().optional(),
  model: z.string().min(1).max(80),
  apiKey: z.string().max(400).optional(),
  markets: z.array(z.string().max(12)).max(20).optional(),
  maxLeverage: z.number().int().optional(),
});
const PatchBody = CreateBody.partial().extend({ status: z.enum(['running', 'paused']).optional(), useSharedKey: z.boolean().optional() }).omit({ name: true });

function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const r = schema.safeParse(body ?? {});
  if (!r.success) throw badRequest('invalid_body', r.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '));
  return r.data;
}

const RANGES: Record<string, number> = { '1d': 86_400_000, '7d': 7 * 86_400_000, '30d': 30 * 86_400_000, all: 3650 * 86_400_000 };

export async function buildApi(s: Services) {
  const app = Fastify({ logger: false, trustProxy: true, bodyLimit: 64 * 1024 });
  await app.register(cors, { origin: true, methods: ['GET', 'POST', 'PATCH', 'DELETE'], exposedHeaders: ['PAYMENT-REQUIRED', 'PAYMENT-RESPONSE', 'X-PAYMENT-RESPONSE'] });

  app.addHook('onRequest', async (req, reply) => {
    if (req.url.startsWith('/v1/stream')) return;
    const wait = ipLimiter.take(req.ip);
    if (wait) {
      reply.header('retry-after', wait).code(429).send({ error: { code: 'rate_limited', message: 'Too many requests. Slow down.' } });
    }
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof HttpError) return reply.code(err.status).send({ error: { code: err.code, message: err.message, details: err.details } });
    if (err instanceof UpstreamError) return reply.code(503).header('retry-after', '10').send({ error: { code: 'market_unavailable', message: err.message } });
    const e = err as { statusCode?: number; message?: string; code?: string };
    if (e.statusCode && e.statusCode < 500) return reply.code(e.statusCode).send({ error: { code: e.code ?? 'bad_request', message: e.message } });
    log.error(`${req.method} ${req.url} failed`, err instanceof Error ? err.stack?.split('\n').slice(0, 4).join(' | ') : err);
    return reply.code(500).send({ error: { code: 'internal', message: 'Something went wrong on our side.' } });
  });

  const viewer = (req: FastifyRequest) => s.auth.address(req);
  const agentOr404 = (slug: string) => {
    const a = s.agents.row(slug);
    if (!a) throw notFound('agent');
    return a;
  };

  // ------------------------------------------------------------------------------------------
  // System
  // ------------------------------------------------------------------------------------------

  app.get('/v1/health', async () => ({ ok: s.market.status().ok, market: s.market.status(), hedera: s.hcs.enabled, storage: storageInfo(), uptimeSec: Math.round((now() - s.startedAt) / 1000) }));

  app.get('/v1/config', async () => ({
    publicUrl: config.publicUrl,
    markets: s.market.coins(),
    startEquity: config.AGENT_START_EQUITY,
    intervalMin: config.AGENT_INTERVAL_MIN,
    sharedKey: {
      enabled: s.agents.house.enabled,
      available: !s.agents.house.blocker(),
      blocker: s.agents.house.blocker(),
      defaultModel: config.HOUSE_DEFAULT_MODEL,
      maxInputPerM: config.HOUSE_MAX_INPUT_PER_M,
      maxOutputPerM: config.HOUSE_MAX_OUTPUT_PER_M,
      dailyBudgetUsd: config.HOUSE_DAILY_BUDGET_USD,
      perAgentDailyUsd: config.HOUSE_AGENT_DAILY_USD,
      spentTodayUsd: s.agents.spentToday('shared'),
      remainingUsd: s.agents.house.status?.remainingUsd ?? null,
    },
    maxLeverage: config.AGENT_MAX_LEVERAGE,
    maxAgentsPerOwner: config.MAX_AGENTS_PER_OWNER,
    maxSteps: config.AGENT_MAX_STEPS,
    fees: config.fees,
    fund: { slug: s.fund.slug, name: config.FUND_NAME, mode: s.fund.mode },
    hedera: s.hcs.stats(),
    ens: s.ens.info(),
    payments: { enabled: !!s.payments, network: config.payments.network, priceUsd: config.SIGNAL_PRICE_USD, asset: config.payments.asset, decimals: config.payments.decimals, assetUsdPrice: config.payments.assetUsdPrice, payTo: config.payments.payTo, facilitator: config.payments.enabled ? config.payments.facilitatorUrl : null },
    challenge: { ...challengeRules(), feeEnabled: !!s.payments && config.CHALLENGE_FEE_USD > 0, rewardPusd: s.treasury.enabled ? config.CHALLENGE_REWARD_PUSD : 0, rewardSymbol: s.treasury.symbol("pusd"), rewardLive: s.treasury.canPay },
    killSwitch: !!config.KILL_SWITCH,
  }));

  // ------------------------------------------------------------------------------------------
  // Markets (all live Hyperliquid data)
  // ------------------------------------------------------------------------------------------

  app.get('/v1/markets', async () => ({ status: s.market.status(), markets: s.market.snapshot() }));

  app.get<{ Params: { coin: string }; Querystring: { interval?: string; limit?: string } }>('/v1/markets/:coin/candles', async (req, reply) => {
    const coin = req.params.coin.toUpperCase();
    if (!s.market.get(coin)) throw notFound('market');
    const interval = (req.query.interval ?? '15m') as Interval;
    if (!INTERVALS.includes(interval)) throw badRequest('bad_interval', `interval must be one of ${INTERVALS.join(', ')}`);
    const candles = await s.market.candles(coin, interval, Math.min(1000, Number(req.query.limit ?? 300) || 300));
    reply.header('cache-control', 'public, max-age=5');
    return { coin, interval, candles };
  });

  app.get<{ Params: { coin: string } }>('/v1/markets/:coin/book', async (req) => {
    const coin = req.params.coin.toUpperCase();
    if (!s.market.get(coin)) throw notFound('market');
    const b = await s.market.book(coin, 1500);
    return { coin, time: b.time, bids: b.bids.slice(0, 12), asks: b.asks.slice(0, 12) };
  });

  app.get('/v1/models', async (_req, reply) => {
    await s.catalog.refresh().catch(() => undefined);
    reply.header('cache-control', 'public, max-age=300');
    return {
      source: `${config.OPENROUTER_BASE_URL}/models`,
      models: s.catalog.list().map((m) => ({ id: m.id, name: m.name, family: m.family, description: m.description, inputPrice: m.inputPrice, outputPrice: m.outputPrice, context: m.context, reasoning: m.reasoning, releaseDate: m.releaseDate, shared: houseEligible(m) })),
    };
  });

  // ------------------------------------------------------------------------------------------
  // Wallet sign-in
  // ------------------------------------------------------------------------------------------

  app.post<{ Body: { address?: string; domain?: string } }>('/v1/auth/nonce', async (req, reply) => {
    if (authLimiter.take(req.ip)) return reply.code(429).send({ error: { code: 'rate_limited', message: 'Too many sign-in attempts.' } });
    return s.auth.nonce(String(req.body?.address ?? ''), req.body?.domain);
  });

  app.post<{ Body: { message?: string; signature?: string } }>('/v1/auth/verify', async (req, reply) => {
    if (authLimiter.take(req.ip)) return reply.code(429).send({ error: { code: 'rate_limited', message: 'Too many sign-in attempts.' } });
    return s.auth.verify(String(req.body?.message ?? ''), String(req.body?.signature ?? ''));
  });

  app.post('/v1/auth/logout', async (req) => {
    s.auth.logout(req);
    return { ok: true };
  });

  app.get('/v1/me', async (req) => {
    const address = s.auth.require(req);
    const rows = s.weights.leaderboard().filter((r) => r.owner === address);
    return { address, isFundOwner: !!config.FUND_OWNER_ADDRESS && config.FUND_OWNER_ADDRESS.toLowerCase() === address, agents: rows };
  });

  // ------------------------------------------------------------------------------------------
  // Agents
  // ------------------------------------------------------------------------------------------

  app.get('/v1/agents', async () => {
    const board = s.weights.leaderboard();
    return { agents: board.map((r) => ({ ...r, thinking: s.agents.isRunning(r.id), ens: config.ENS_PARENT_NAME ? `${r.slug}.${config.ENS_PARENT_NAME}` : null })) };
  });

  // Creating an agent enters it in the challenge. With x402 on, that costs CHALLENGE_FEE_USD,
  // paid to the payTo account as an x402 transfer: the first request validates the agent and
  // answers 402 with the requirements, the retry carries the signed payment.
  app.post('/v1/agents', async (req, reply) => {
    const owner = s.auth.require(req);
    const fee = s.payments && config.CHALLENGE_FEE_USD > 0 ? config.CHALLENGE_FEE_USD : 0;
    const paying = !!(req.headers[HEADER_PAYMENT_SIGNATURE] ?? req.headers[HEADER_PAYMENT_LEGACY]);
    const limiter = fee && !paying ? probeLimiter : createLimiter;
    if (limiter.take(owner) || limiter.take(`ip:${req.ip}`)) return reply.code(429).send({ error: { code: 'rate_limited', message: 'You are creating agents too quickly. Try again later.' } });
    const body = parse(CreateBody, req.body);
    const pay = fee
      ? async () => {
          const p = s.payments!;
          const charge = await p.charge(req, reply, {
            amount: p.usdToAtomic(fee),
            description: `The Pit challenge entry: one agent with a ${config.AGENT_START_EQUITY.toLocaleString('en-US')} USD paper account; pass +${config.CHALLENGE_TARGET_PCT}% before -${config.CHALLENGE_MAX_LOSS_PCT}%`,
            purpose: 'challenge',
            agentId: 'challenge',
            resourcePath: '/v1/agents',
          });
          if (!charge) return null;
          if (charge.consumedBy) throw new HttpError(409, 'payment_consumed', 'This payment already entered another agent. Sign a new one.');
          return {
            ref: charge.tx,
            commit: (agentId: string) => {
              p.consume(charge.paymentId, agentId);
              s.db.run(
                "INSERT INTO ledger_entries(id, ts, kind, category, amount_usd, note, ref) VALUES (?, ?, 'income', 'challenge_fee', ?, ?, ?)",
                newId('led'), now(), p.atomicToUsd(charge.amount), `challenge entry for ${agentId} from ${charge.payer}`, charge.tx,
              );
              s.hcs.enqueue('fund', 'challenge', agentId, { event: 'challenge_fee', agentId, payer: charge.payer, amountUsd: fee, tx: charge.tx });
            },
          };
        }
      : undefined;
    const row = await s.agents.create(owner, body, pay);
    if (!row) return reply;
    return reply.code(201).send({ agent: s.agents.view(row, owner) });
  });

  app.get<{ Params: { slug: string } }>('/v1/agents/:slug', async (req) => {
    const a = agentOr404(req.params.slug);
    const v = viewer(req);
    const account = a.kind === 'fund' ? await s.fund.account().catch(() => null) : s.paper.account(a.id);
    const w = s.db.get<{ weight: number; score: number; inputs: string }>('SELECT weight, score, inputs FROM weights WHERE agent_id = ?', a.id);
    return { agent: s.agents.view(a, v), account, weight: w ? { weight: w.weight, score: w.score, inputs: JSON.parse(w.inputs) } : null, reward: s.treasury.rewardFor(a.id) };
  });

  app.patch<{ Params: { slug: string } }>('/v1/agents/:slug', async (req) => {
    const owner = s.auth.require(req);
    const body = parse(PatchBody, req.body);
    const row = await s.agents.update(owner, req.params.slug, body);
    return { agent: s.agents.view(row, owner) };
  });

  app.delete<{ Params: { slug: string } }>('/v1/agents/:slug', async (req) => {
    const owner = s.auth.require(req);
    await s.agents.remove(owner, req.params.slug);
    return { ok: true };
  });

  app.post<{ Params: { slug: string } }>('/v1/agents/:slug/run', async (req, reply) => {
    const owner = s.auth.require(req);
    s.agents.runNow(owner, req.params.slug);
    return reply.code(202).send({ ok: true });
  });

  app.get<{ Params: { slug: string }; Querystring: { range?: string } }>('/v1/agents/:slug/equity', async (req) => {
    const a = agentOr404(req.params.slug);
    const range = RANGES[req.query.range ?? '7d'] ?? RANGES['7d']!;
    return { points: s.paper.equityCurve(a.id, range) };
  });

  app.get<{ Params: { slug: string }; Querystring: { limit?: string } }>('/v1/agents/:slug/fills', async (req) => {
    const a = agentOr404(req.params.slug);
    const fills = s.paper.fills(a.id, Math.min(500, Number(req.query.limit ?? 200) || 200));
    const links = s.hcs.linksFor('fill', fills.map((f) => f.id));
    return { fills: fills.map((f) => ({ ...f, hcs: links.get(f.id) ?? null })) };
  });

  app.get<{ Params: { slug: string }; Querystring: { limit?: string } }>('/v1/agents/:slug/orders', async (req) => {
    const a = agentOr404(req.params.slug);
    return { orders: s.paper.orders(a.id, Math.min(200, Number(req.query.limit ?? 50) || 50)) };
  });

  app.get<{ Params: { slug: string }; Querystring: { limit?: string; before?: string } }>('/v1/agents/:slug/runs', async (req) => {
    const a = agentOr404(req.params.slug);
    return { runs: s.agents.runs(a.id, viewer(req), Math.min(50, Number(req.query.limit ?? 15) || 15), req.query.before ? Number(req.query.before) : undefined) };
  });

  app.get<{ Params: { slug: string } }>('/v1/agents/:slug/hedera', async (req) => {
    const a = agentOr404(req.params.slug);
    const rows = s.db.all<{ id: number }>(
      `SELECT h.id FROM hcs_messages h WHERE (h.ref_type = 'agent' AND h.ref_id = ?) OR (h.ref_type = 'run' AND h.ref_id IN (SELECT id FROM runs WHERE agent_id = ?)) OR (h.ref_type = 'fill' AND h.ref_id IN (SELECT id FROM fills WHERE agent_id = ?)) OR (h.ref_type = 'mark' AND h.ref_id LIKE ?)
       ORDER BY h.id DESC LIMIT 100`,
      a.id, a.id, a.id, `${a.id}:%`,
    );
    return { messages: rows.map((r) => s.hcs.message(r.id)).filter(Boolean).map((m) => ({ ...m!, payload: JSON.parse(m!.payload) as unknown })) };
  });

  app.get<{ Params: { slug: string } }>('/v1/agents/:slug/chat', async (req) => {
    const owner = s.auth.require(req);
    return s.agents.chatHistory(owner, req.params.slug);
  });

  app.post<{ Params: { slug: string }; Body: { message?: string } }>('/v1/agents/:slug/chat', async (req, reply) => {
    const owner = s.auth.require(req);
    if (chatLimiter.take(owner)) return reply.code(429).send({ error: { code: 'rate_limited', message: 'Slow down: at most 20 messages every 10 minutes.' } });
    return reply.code(202).send(s.agents.chat(owner, req.params.slug, String(req.body?.message ?? '')));
  });

  // ------------------------------------------------------------------------------------------
  // Floor feed, fund, Hedera
  // ------------------------------------------------------------------------------------------

  app.get('/v1/feed', async () => {
    const fills = s.paper.recentFills(40);
    const runs = s.agents.recentRuns(30);
    const fl = s.hcs.linksFor('fill', fills.map((f) => f.id));
    const rl = s.hcs.linksFor('run', runs.map((r) => r.id));
    return { fills: fills.map((f) => ({ ...f, hcs: fl.get(f.id) ?? null })), runs: runs.map((r) => ({ ...r, hcs: rl.get(r.id) ?? null })) };
  });

  // Pit Boss's governed treasury on Base mainnet (Bloxchain): deployment record and live balances.
  app.get('/v1/treasury', async () => ({ treasury: s.treasury.info() }));

  // The fund's owner asks Pit Boss to move treasury funds. Any token can be asked for: the Bloxchain
  // account decides, and refuses on-chain whatever its policy doesn't allow.
  const TransferBody = z.object({ to: z.string().regex(/^0x[0-9a-fA-F]{40}$/), token: z.enum(['pusd', 'prisk']), amount: z.number().positive().max(1_000_000) });
  app.post('/v1/treasury/transfer', async (req) => {
    const who = s.auth.require(req);
    if (!config.FUND_OWNER_ADDRESS || config.FUND_OWNER_ADDRESS.toLowerCase() !== who) throw new HttpError(403, 'not_fund_owner', "Only the fund's owner can direct the treasury.");
    if (!s.treasury.canPay) throw new HttpError(503, 'treasury_offline', s.treasury.problem ?? 'The treasury is not set up on this server.');
    const body = parse(TransferBody, req.body);
    const payout = await s.treasury.requestTransfer(who, body.to, body.token, body.amount);
    return { payout: s.treasury.payouts(50).find((p) => p.id === payout.id) ?? null };
  });

  app.get('/v1/fund', async (req) => {
    const a = s.agents.row(s.fund.slug);
    return { agent: a ? s.agents.view(a, viewer(req)) : null, status: await s.fund.status(), crowd: s.weights.crowd() };
  });

  app.get('/v1/hedera', async () => ({ ...s.hcs.stats(), chains: Object.fromEntries(TOPICS.map((t) => [t, s.hcs.verifyChain(t)])), recent: s.hcs.recent(30) }));

  app.get<{ Querystring: { topic?: string; limit?: string } }>('/v1/hedera/messages', async (req) => {
    const topic = req.query.topic as TopicKey | undefined;
    if (topic && !TOPICS.includes(topic)) throw badRequest('bad_topic', `topic must be one of ${TOPICS.join(', ')}`);
    return { messages: s.hcs.recent(Math.min(200, Number(req.query.limit ?? 50) || 50), topic) };
  });

  app.get<{ Params: { id: string } }>('/v1/hedera/messages/:id', async (req) => {
    const m = s.hcs.message(Number(req.params.id));
    if (!m) throw notFound('message');
    return m;
  });

  app.get('/v1/ens', async () => s.ens.info());

  // ------------------------------------------------------------------------------------------
  // x402: the floor signal, paid per call on Hedera
  // ------------------------------------------------------------------------------------------

  app.get('/v1/signal', async (req, reply) => {
    if (!s.payments) return reply.code(503).send({ error: { code: 'payments_off', message: 'x402 payments are not configured on this server (PAYMENT_NETWORK=off).' } });
    const charge = await s.payments.charge(req, reply, {
      amount: s.payments.usdToAtomic(config.SIGNAL_PRICE_USD),
      description: 'The Pit floor signal: weighted agent consensus, crowd positioning and the house fund book',
      purpose: 'signal',
      agentId: 'signal',
      resourcePath: '/v1/signal',
    });
    if (!charge) return reply;
    if (charge.consumedBy) throw new HttpError(409, 'payment_consumed', 'This payment was already used for a signal. Sign a new one.');
    const id = newId('sig');
    s.db.tx(() => {
      s.payments!.consume(charge.paymentId, id);
      s.db.run("INSERT INTO ledger_entries(id, ts, kind, category, amount_usd, note, ref) VALUES (?, ?, 'income', 'x402_signal', ?, ?, ?)", newId('led'), now(), s.payments!.atomicToUsd(charge.amount), `signal for ${charge.payer}`, charge.tx);
      s.hcs.enqueue('fund', 'signal', id, { event: 'signal_sold', payer: charge.payer, amountUsd: config.SIGNAL_PRICE_USD, tx: charge.tx });
    });
    return signalBody(s, id, charge.tx);
  });

  // ------------------------------------------------------------------------------------------
  // ENS CCIP-Read gateway
  // ------------------------------------------------------------------------------------------

  app.get<{ Params: { sender: string; data: string } }>('/ens/:sender/:data', async (req, reply) => {
    reply.header('access-control-allow-origin', '*');
    return s.ens.answer(req.params.sender, req.params.data);
  });
  app.post<{ Body: { sender?: string; data?: string } }>('/ens', async (req, reply) => {
    reply.header('access-control-allow-origin', '*');
    return s.ens.answer(String(req.body?.sender ?? ''), String(req.body?.data ?? ''));
  });

  // ------------------------------------------------------------------------------------------
  // Live stream (Server-Sent Events). Chat is private and never streamed.
  // ------------------------------------------------------------------------------------------

  let streams = 0;
  app.get('/v1/stream', (req: FastifyRequest, reply: FastifyReply) => {
    if (streams >= 2000) return reply.code(503).send({ error: { code: 'busy', message: 'Too many live connections.' } });
    streams++;
    reply.raw.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive', 'x-accel-buffering': 'no', 'access-control-allow-origin': '*' });
    reply.raw.write(`retry: 3000\n\n`);
    const send = (e: BusEvent) => {
      if (e.type === 'chat') return;
      reply.raw.write(`event: ${e.type}\ndata: ${JSON.stringify(e.data)}\n\n`);
    };
    bus.on('event', send);
    const ping = setInterval(() => reply.raw.write(`: ping\n\n`), 20_000);
    req.raw.on('close', () => {
      streams--;
      clearInterval(ping);
      bus.off('event', send);
    });
  });

  // ------------------------------------------------------------------------------------------
  // Web app (production build)
  // ------------------------------------------------------------------------------------------

  const dist = resolve(config.root, 'apps/web/dist');
  if (existsSync(resolve(dist, 'index.html'))) {
    // wildcard: files from a rebuild are served without a restart. Hashed assets are immutable;
    // index.html is always revalidated so a deploy reaches open tabs on their next navigation.
    await app.register(fastifyStatic, {
      root: dist,
      prefix: '/',
      wildcard: true,
      cacheControl: false,
      setHeaders: (res, path) => {
        res.setHeader('cache-control', path.includes(`${sep}assets${sep}`) ? 'public, max-age=31536000, immutable' : 'no-cache');
      },
    });
    app.setNotFoundHandler((req, reply) => {
      const path = req.url.split('?')[0] ?? '';
      // Client-side routes get the app; a missing file (e.g. a stale asset) gets a real 404, not HTML.
      if (req.method === 'GET' && !path.startsWith('/v1/') && !path.startsWith('/ens') && !/\.[a-z0-9]{1,8}$/i.test(path)) {
        return reply.header('cache-control', 'no-cache').type('text/html').sendFile('index.html');
      }
      return reply.code(404).send({ error: { code: 'not_found', message: 'Not found' } });
    });
  } else {
    app.setNotFoundHandler((_req, reply) => reply.code(404).send({ error: { code: 'not_found', message: 'Not found' } }));
  }

  return app;
}

function signalBody(s: Services, id: string, tx: string) {
  const crowd = s.weights.crowd();
  const fundRow = s.agents.row(s.fund.slug);
  const lastFundRun = fundRow
    ? s.db.get<{ id: string; summary: string | null; finished_at: number }>("SELECT id, summary, finished_at FROM runs WHERE agent_id = ? AND status = 'ok' AND trigger != 'chat' ORDER BY started_at DESC LIMIT 1", fundRow.id)
    : undefined;
  const fundAcct = s.fund.mode === 'live' ? s.weights.overrides.get(s.fund.agentId) ?? null : null;
  const top = s.weights
    .leaderboard()
    .filter((r) => r.kind === 'user' && r.weight > 0)
    .slice(0, 10)
    .map((r) => ({ agent: r.slug, weight: sig(r.weight, 3), pnlPct: sig(r.pnlPct, 3), positions: r.positions.map((p) => ({ coin: p.coin, side: p.side, pctOfEquity: r.equity ? sig((p.notional / r.equity) * 100, 3) : null })) }));
  return {
    id,
    paymentTx: tx,
    generatedAt: now(),
    markets: s.market.snapshot().map((m) => ({ coin: m.coin, mid: m.mid, fundingHourly: m.fundingHourly, change24hPct: m.change24hPct })),
    consensus: Object.fromEntries(Object.entries(crowd.coins).map(([c, v]) => [c, { weightedNetExposure: sig(v.weightedNet, 3), longs: v.longs, shorts: v.shorts, netNotionalUsd: Math.round(v.netNotional) }])),
    topAgents: top,
    fund: {
      mode: s.fund.mode,
      latestNote: lastFundRun?.summary ?? null,
      noteAt: lastFundRun?.finished_at ?? null,
      hedera: lastFundRun ? s.hcs.forRef('run', lastFundRun.id)[0] ?? null : null,
      positions: (fundAcct?.positions ?? []).map((p) => ({ coin: p.coin, side: p.side, size: p.size, entryPx: p.entryPx, slPx: p.slPx, tpPx: p.tpPx })),
    },
  };
}
