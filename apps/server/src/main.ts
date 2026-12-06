import { config, fundLlmBlocker, liveBlocker, storageInfo } from './config';
import { openDb } from './db';
import { MarketData } from './market';
import { Hcs } from './hcs';
import { PaperEngine } from './paper';
import { News } from './news';
import { ModelCatalog, HouseKey } from './llm';
import { Weights } from './weights';
import { Agents } from './agents';
import { Fund } from './fund';
import { Auth } from './auth';
import { EnsGateway } from './ens';
import { Payments } from './payments';
import { PaidSignal } from './paidsignal';
import { Challenges } from './challenge';
import { Treasury } from './treasury';
import { buildApi } from './api';
import { every, logger, now, setLogLevel } from './util';

setLogLevel(config.LOG_LEVEL === 'fatal' ? 'error' : config.LOG_LEVEL === 'trace' ? 'debug' : config.LOG_LEVEL);
const log = logger('main');

async function startMarket(market: MarketData) {
  for (let attempt = 1; ; attempt++) {
    try {
      await market.start();
      return;
    } catch (err) {
      const wait = Math.min(30, 2 ** Math.min(attempt, 5));
      log.warn(`Hyperliquid is unreachable (attempt ${attempt}); retrying in ${wait}s`, err instanceof Error ? err.message : err);
      await new Promise((r) => setTimeout(r, wait * 1000));
    }
  }
}

async function main() {
  const startedAt = now();
  const db = openDb(config.DATA_DIR);
  const market = new MarketData();
  try {
    market.loadOiSamples(JSON.parse(db.kvGet('oi_history') ?? 'null'));
  } catch {
    log.warn('saved open-interest history was unreadable; starting it fresh');
  }
  const saveOi = () => db.kvSet('oi_history', JSON.stringify(market.oiSamples()));
  await startMarket(market);

  const hcs = new Hcs(db);
  const paper = new PaperEngine(db, market, hcs);
  const news = new News(db);
  const catalog = new ModelCatalog();
  await catalog.refresh().catch((err) => log.warn('OpenRouter model catalog unavailable for now', err instanceof Error ? err.message : err));
  const weights = new Weights(db, paper);
  const house = new HouseKey();
  const agents = new Agents(db, market, paper, news, weights, hcs, catalog, house);
  const treasury = new Treasury(db, hcs);
  const challenges = new Challenges(db, paper, market, hcs, (id, slug, owner) => treasury.rewardPassedAgent(id, slug, owner));
  const fund = new Fund(db, market, paper, hcs, catalog, weights);
  fund.ensure(agents);
  const auth = new Auth(db);
  const ens = new EnsGateway(db, weights);
  let payments: Payments | null = null;
  if (config.payments.enabled) {
    payments = new Payments(db);
    payments.bootstrap();
    await payments.init();
  }
  const paidSignal = new PaidSignal(db, hcs, payments);
  agents.paidSignal = paidSignal;
  fund.paidSignal = paidSignal;

  paper.start();
  agents.start();
  treasury.resume();
  const stops = [
    every('hcs', 3000, () => hcs.flush(), { immediate: true }),
    every('weights', 5 * 60_000, () => void weights.recompute(), { immediate: true }),
    every('catalog', 6 * 3600_000, () => catalog.refresh(true)),
    every('fund-live', 60_000, () => fund.refreshLive(), { immediate: true }),
    every('oi-history', 5 * 60_000, saveOi),
    challenges.start(),
    ...(treasury.enabled ? [every('treasury', 120_000, () => treasury.refresh(), { immediate: true })] : []),
    ...(config.NEWS_ENABLED ? [every('news', 5 * 60_000, () => news.refresh(), { immediate: true, jitterMs: 20_000 })] : []),
  ];

  const app = await buildApi({ db, market, paper, agents, fund, weights, hcs, catalog, auth, ens, payments, news, treasury, startedAt });
  await app.listen({ port: config.PORT, host: config.HOST });

  log.info(`The Pit is live on ${config.publicUrl}`);
  log.info(`markets ${market.coins().join(', ')} from Hyperliquid; agents start with $${config.AGENT_START_EQUITY.toLocaleString('en-US')} paper`);
  log.info(`Hedera ${hcs.enabled ? `publishing to ${config.HEDERA_NETWORK}` : 'not configured: records are hash-chained locally and will publish once HEDERA_* is set'}`);
  log.info(`fund ${config.FUND_NAME}: ${liveBlocker() ? `waiting, real money only (${liveBlocker()})` : 'LIVE on Hyperliquid ' + config.HL_NETWORK}${fundLlmBlocker() ? `, paused (${fundLlmBlocker()})` : ''}`);
  const storage = storageInfo();
  if (storage.warning) log.warn(storage.warning);
  else log.info(`data in ${storage.dataDir}${storage.persistent ? ' (persistent disk)' : ''}`);
  log.info(`Bloxchain treasury ${treasury.enabled ? `on ${treasury.info()!.chainName} at ${treasury.info()!.account.address}; payouts ${treasury.canPay ? 'live' : `off (${treasury.problem})`}` : 'not deployed (run pnpm bloxchain:treasury)'}`);
  log.info(`paid input for the fund: ${paidSignal.enabled ? config.FUND_SIGNAL_URL : `off (${paidSignal.blocker})`}`);
  log.info(`x402 signal ${payments ? `on ${config.payments.network} at $${config.SIGNAL_PRICE_USD}` : 'off'}; ENS ${ens.enabled ? `*.${config.ENS_PARENT_NAME} (signer ${ens.signerAddress})` : 'off'}`);

  let closing = false;
  const shutdown = async (sig: string) => {
    if (closing) return;
    closing = true;
    log.info(`${sig}: shutting down`);
    for (const s of stops) s();
    saveOi();
    agents.stop();
    paper.stop();
    market.stop();
    await app.close().catch(() => undefined);
    hcs.close();
    db.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
