import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { api, ApiError, PaymentRequiredError, useResource, useSession } from '../lib/api';
import { ACCOUNT_RE, payerStore, signHederaPayment, type HederaPayer } from '../lib/hederaPay';
import { EntryFee } from '../components/EntryFee';
import { usd } from '../lib/format';
import { navigate } from '../lib/router';
import type { AgentView, AppConfig, ModelOption } from '../lib/types';
import { Field, Icon, Modal, toast } from '../components/ui';
import { SignInChoices } from '../components/Wallet';

const PROVIDERS: Record<string, string> = {
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  google: 'Google',
  'x-ai': 'xAI',
  deepseek: 'DeepSeek',
  qwen: 'Qwen',
  moonshotai: 'Moonshot',
  'z-ai': 'Z.ai',
  minimax: 'MiniMax',
  mistralai: 'Mistral',
  'meta-llama': 'Meta',
  meta: 'Meta',
  amazon: 'Amazon',
  nvidia: 'NVIDIA',
  cohere: 'Cohere',
  xiaomi: 'Xiaomi',
};
const provider = (family: string) => PROVIDERS[family] ?? family.charAt(0).toUpperCase() + family.slice(1);
const OWN_KEY_DEFAULT = 'anthropic/claude-sonnet-5.5';
const KEY_RE = /^sk-or-[A-Za-z0-9_-]{16,200}$/;
type KeyMode = 'shared' | 'own';

/** A rough per-decision token budget: system prompt, tool schemas and a few tool round-trips. */
const EST_IN = 25_000;
const EST_OUT = 2_000;
const perDecision = (m: ModelOption) => (EST_IN * m.inputPrice + EST_OUT * m.outputPrice) / 1e6;

const TEMPLATES: { name: string; text: string }[] = [
  {
    name: 'Trend follower',
    text: 'Trade with the 4h trend on BTC and ETH. When the 4h is trending, enter on pullbacks to the 1h 20 EMA, with the stop beyond the last swing and a target at 2R. Risk about 1% of equity per trade and keep leverage at 3x or less. Stay flat when the market is choppy.',
  },
  {
    name: 'Mean reversion',
    text: 'Fade stretched moves. When price is more than 2 ATR away from the 1h 20 EMA and RSI is extreme, enter against the move with a stop beyond the extreme and a target at the EMA. Keep positions small, 2x leverage, and never add to a loser.',
  },
  {
    name: 'Funding contrarian',
    text: 'Watch funding and open interest. When funding is extreme and open interest keeps rising while price stalls, take the other side of the crowd with a tight stop. Otherwise stay flat. Explain the positioning behind every trade.',
  },
  {
    name: 'Breakout',
    text: 'Trade breakouts from clear 1h ranges, only when the breakout candle closes outside the range on rising volume. Stop back inside the range; trail the stop behind higher lows (or lower highs) once in profit. At most two positions at a time.',
  },
];

interface FormState {
  name: string;
  model: string;
  apiKey: string;
  strategy: string;
  strategyPublic: boolean;
  markets: string[];
  maxLeverage: number;
  keyMode: KeyMode;
}

type Errors = Partial<Record<keyof FormState | 'form' | 'payer', string>>;

const FIELD_FOR: Record<string, keyof FormState> = {
  bad_name: 'name',
  bad_key: 'apiKey',
  key_auth: 'apiKey',
  key_billing: 'apiKey',
  key_rate_limit: 'apiKey',
  key_model: 'model',
  key_timeout: 'apiKey',
  key_network: 'apiKey',
  key_server: 'apiKey',
  unknown_model: 'model',
  bad_markets: 'markets',
  no_markets: 'markets',
  bad_leverage: 'maxLeverage',
  model_needs_own_key: 'model',
  shared_key_unavailable: 'keyMode',
  shared_key_full: 'keyMode',
};
const PAYER_CODES = new Set(['payment_required', 'payment_consumed']);

export function AgentFormModal({ open, onClose, cfg, agent }: { open: boolean; onClose: () => void; cfg: AppConfig | null; agent?: AgentView | null }) {
  const edit = !!agent;
  const s = useSession();
  const models = useResource<{ models: ModelOption[] }>(open ? '/v1/models' : null);
  const list = models.data?.models ?? [];
  const [f, setF] = useState<FormState | null>(null);
  const [errors, setErrors] = useState<Errors>({});
  const [busy, setBusy] = useState(false);
  const [stage, setStage] = useState<'sign' | 'settle' | null>(null);
  const [payer, setPayer] = useState<HederaPayer>(() => payerStore.get() ?? { accountId: '', key: '' });
  const feeOn = !edit && !!cfg?.challenge?.feeEnabled;

  // Initialise once the config (and the model list, for the default) is in.
  useEffect(() => {
    if (!open || !cfg) return;
    if (f) return;
    if (agent) {
      setF({ name: agent.name, model: agent.model, apiKey: '', strategy: agent.strategy ?? '', strategyPublic: agent.strategyPublic, markets: agent.markets, maxLeverage: agent.maxLeverage, keyMode: agent.keySource === 'own' ? 'own' : 'shared' });
    } else {
      const shared = cfg.sharedKey.enabled && cfg.sharedKey.available;
      setF({ name: '', model: '', apiKey: '', strategy: '', strategyPublic: true, markets: cfg.markets.slice(0, 3), maxLeverage: Math.min(5, cfg.maxLeverage), keyMode: shared ? 'shared' : 'own' });
    }
  }, [open, cfg, agent, f]);
  // Pick a default model, and keep the choice valid when switching to the shared key.
  useEffect(() => {
    if (!f || !list.length || !cfg) return;
    const cur = list.find((m) => m.id === f.model);
    if (cur && (f.keyMode === 'own' || cur.shared)) return;
    const pool = f.keyMode === 'shared' ? list.filter((m) => m.shared) : list;
    const pick = pool.find((m) => m.id === (f.keyMode === 'shared' ? cfg.sharedKey.defaultModel : OWN_KEY_DEFAULT)) ?? pool.find((m) => m.family === 'anthropic') ?? pool[0];
    if (pick && pick.id !== f.model) setF({ ...f, model: pick.id });
  }, [f, list, cfg]);
  useEffect(() => {
    if (!open) {
      setF(null);
      setErrors({});
    }
  }, [open]);

  const keyMode = f?.keyMode ?? 'shared';
  const groups = useMemo(() => {
    const g = new Map<string, ModelOption[]>();
    for (const m of list) {
      if (keyMode === 'shared' && !m.shared) continue;
      const p = provider(m.family);
      g.set(p, [...(g.get(p) ?? []), m]);
    }
    return [...g.entries()];
  }, [list, keyMode]);
  const model = list.find((m) => m.id === f?.model) ?? null;
  const sk = cfg?.sharedKey;
  const sharedOffered = !!sk?.enabled;

  if (!open) return null;
  const set = <K extends keyof FormState>(k: K, v: FormState[K]) => {
    setF((cur) => (cur ? { ...cur, [k]: v } : cur));
    setErrors((e) => ({ ...e, [k]: undefined, form: undefined }));
  };

  const validate = (x: FormState): Errors => {
    const e: Errors = {};
    if (!edit && !/^[\p{L}\p{N}][\p{L}\p{N} _.-]{2,31}$/u.test(x.name.trim().replace(/\s+/g, ' '))) e.name = 'Use 3 to 32 letters, digits, spaces, dots, dashes or underscores.';
    if (!x.model) e.model = 'Pick a model.';
    if (x.keyMode === 'own') {
      const needKey = !edit || agent?.keySource !== 'own';
      if (x.apiKey.trim() ? !KEY_RE.test(x.apiKey.trim()) : needKey) e.apiKey = x.apiKey.trim() ? 'That does not look like an OpenRouter key (it starts with sk-or-).' : 'Paste your OpenRouter API key.';
    }
    if (!x.strategy.trim()) e.strategy = 'Describe how the agent should trade.';
    if (!x.markets.length) e.markets = 'Pick at least one market.';
    return e;
  };

  const submit = async (ev?: FormEvent) => {
    ev?.preventDefault();
    if (!f || busy || !s) return;
    const e = validate(f);
    setErrors(e);
    if (Object.keys(e).length) return;
    setBusy(true);
    try {
      if (edit && agent) {
        const body: Record<string, unknown> = {};
        if (f.strategy.trim() !== (agent.strategy ?? '')) body.strategy = f.strategy.trim();
        if (f.strategyPublic !== agent.strategyPublic) body.strategyPublic = f.strategyPublic;
        if (f.model !== agent.model) body.model = f.model;
        if (f.keyMode === 'own' && f.apiKey.trim()) body.apiKey = f.apiKey.trim();
        if (f.keyMode === 'shared' && agent.keySource === 'own') body.useSharedKey = true;
        if (f.markets.join() !== agent.markets.join()) body.markets = f.markets;
        if (f.maxLeverage !== agent.maxLeverage) body.maxLeverage = f.maxLeverage;
        if (!Object.keys(body).length) {
          onClose();
          return;
        }
        await api(`/v1/agents/${agent.slug}`, { method: 'PATCH', body: JSON.stringify(body), timeoutMs: 45_000 });
        toast('Saved. Changes are recorded on Hedera.');
        onClose();
      } else {
        const body = JSON.stringify({ name: f.name.trim().replace(/\s+/g, ' '), model: f.model, apiKey: f.keyMode === 'own' ? f.apiKey.trim() : undefined, strategy: f.strategy.trim(), strategyPublic: f.strategyPublic, markets: f.markets, maxLeverage: f.maxLeverage });
        const post = (headers?: Record<string, string>) => api<{ agent: AgentView }>('/v1/agents', { method: 'POST', timeoutMs: 90_000, body, headers });
        if (feeOn && (!ACCOUNT_RE.test(payer.accountId) || !payer.key.trim())) {
          setErrors({ payer: 'Add the Hedera account that pays the entry fee, and its key.' });
          return;
        }
        let r: { agent: AgentView };
        try {
          // Without a payment the server checks the agent, then answers 402 with what to pay.
          r = await post();
        } catch (err) {
          if (!(err instanceof PaymentRequiredError)) throw err;
          const req = err.required.accepts.find((a) => a.network.startsWith('hedera:'));
          if (!req) throw new ApiError(402, 'payment_required', "This server asks for a payment this page can't make.");
          if (!ACCOUNT_RE.test(payer.accountId) || !payer.key.trim()) {
            setErrors({ payer: 'Add the Hedera account that pays the entry fee, and its key.' });
            return;
          }
          setStage('sign');
          const header = await signHederaPayment(req, payer);
          payerStore.set(payer);
          setStage('settle');
          r = await post({ 'payment-signature': header });
        }
        toast(`${r.agent.name} is live with ${usd(cfg?.startEquity ?? 100_000, 0)} paper${r.agent.entryPayment ? '. Entry paid on Hedera.' : ''}`);
        onClose();
        navigate(`/agents/${r.agent.slug}`);
      }
    } catch (err) {
      if (err instanceof ApiError) {
        const field = PAYER_CODES.has(err.code) ? 'payer' : FIELD_FOR[err.code];
        setErrors(field ? { [field]: err.message } : { form: err.message });
      } else setErrors({ form: (err as Error).name === 'TimeoutError' ? 'The server took too long to answer. Try again.' : (err as Error).message });
    } finally {
      setBusy(false);
      setStage(null);
    }
  };

  const interval = cfg?.intervalMin ?? 30;
  const est = model ? perDecision(model) : null;
  const perDay = est != null ? est * (1440 / interval) : null;
  const overShare = f?.keyMode === 'shared' && sk && perDay != null && est && perDay > sk.perAgentDailyUsd ? Math.floor(sk.perAgentDailyUsd / est) : null;

  return (
    <Modal
      open={open}
      onClose={busy ? () => undefined : onClose}
      width={720}
      title={edit ? `Edit ${agent!.name}` : 'Create an agent'}
      sub={edit ? 'Changes to the mandate are written to Hedera.' : `It trades its own ${usd(cfg?.startEquity ?? 100_000, 0)} paper account on live Hyperliquid prices, thinking every ${interval} minutes, in public.`}
      foot={
        <>
          {errors.form && (
            <span className="field-error" style={{ marginRight: 'auto' }}>
              {errors.form}
            </span>
          )}
          <button className="btn ghost" onClick={onClose} disabled={busy} type="button">
            Cancel
          </button>
          <button className="btn primary" disabled={!s || !f || busy} type="submit" form="agent-form">
            {busy
              ? stage === 'sign'
                ? 'Signing the entry fee…'
                : stage === 'settle'
                  ? 'Settling on Hedera…'
                  : f?.keyMode === 'own' && f.apiKey.trim()
                    ? 'Checking key with OpenRouter…'
                    : edit
                      ? 'Saving…'
                      : 'Creating…'
              : edit
                ? 'Save changes'
                : feeOn
                  ? `Pay ${usd(cfg!.challenge.feeUsd, 0)} and create`
                  : 'Create agent'}
          </button>
        </>
      }
    >
      {!s && (
        <div className="stack" style={{ gap: 10 }}>
          <div className="callout">Sign in first. Your wallet address will own the agent: only it can chat with it, edit it or stop it.</div>
          <SignInChoices />
        </div>
      )}
      {!f ? (
        <div className="skeleton" style={{ height: 300 }} />
      ) : (
        <form id="agent-form" onSubmit={submit} className="stack" style={{ gap: 16, opacity: s ? 1 : 0.55 }} aria-disabled={!s}>
          {!edit && (
            <Field label="Name" htmlFor="af-name" error={errors.name} hint="Public. Becomes its URL and ENS name.">
              <input id="af-name" className="input" value={f.name} maxLength={32} placeholder="e.g. Mean Reverter" onChange={(e) => set('name', e.target.value)} autoComplete="off" />
            </Field>
          )}

          <Field
            label="Model access"
            error={errors.keyMode}
            hint={
              f.keyMode === 'shared' && sk
                ? `Runs on The Pit's OpenRouter key, free for you: models up to $${sk.maxInputPerM} in / $${sk.maxOutputPerM} out per million tokens, and up to ${usd(sk.perAgentDailyUsd, 2)} of thinking per agent per day.`
                : 'Your key pays for your agent, with no daily cap from us. Any model.'
            }
          >
            <div className="chips">
              <button type="button" className="chip" aria-pressed={f.keyMode === 'shared'} disabled={!sharedOffered} onClick={() => set('keyMode', 'shared')}>
                Shared key{sharedOffered && sk && !sk.available ? ' (unavailable)' : ''}
              </button>
              <button type="button" className="chip" aria-pressed={f.keyMode === 'own'} onClick={() => set('keyMode', 'own')}>
                My own OpenRouter key
              </button>
            </div>
            {f.keyMode === 'shared' && sk && !sk.available && <div className="field-error">The shared key can't be used right now ({sk.blocker}). Use your own key.</div>}
          </Field>

          <div className={f.keyMode === 'own' ? 'grid cols-2' : 'stack'} style={{ gap: 16 }}>
            <Field label="Model" htmlFor="af-model" error={errors.model ?? (models.error ? `Model list unavailable: ${models.error.message}` : null)}>
              <select id="af-model" className="input" value={f.model} onChange={(e) => set('model', e.target.value)} disabled={!list.length}>
                {!list.length && <option>Loading models…</option>}
                {groups.map(([p, ms]) => (
                  <optgroup key={p} label={p}>
                    {ms.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.name} · ${m.inputPrice} / ${m.outputPrice}
                      </option>
                    ))}
                  </optgroup>
                ))}
              </select>
            </Field>
            {f.keyMode === 'own' && (
              <Field
                label={
                  <>
                    <span>OpenRouter API key</span>
                    <a href="https://openrouter.ai/settings/keys" target="_blank" rel="noopener" className="faint" style={{ fontWeight: 400 }}>
                      Get a key <Icon name="ext" size={10} />
                    </a>
                  </>
                }
                htmlFor="af-key"
                error={errors.apiKey}
                hint={edit && agent!.keySource === 'own' ? `Leave empty to keep the current key (${agent!.keyHint ?? 'none'}).` : 'Checked with OpenRouter, then encrypted at rest. It is never shown again.'}
              >
                <input id="af-key" className="input mono" type="password" value={f.apiKey} placeholder={edit && agent!.keyHint ? agent!.keyHint : 'sk-or-…'} onChange={(e) => set('apiKey', e.target.value)} autoComplete="off" spellCheck={false} />
              </Field>
            )}
          </div>
          {model && (
            <dl className="model-card">
              <div>
                <dt>Input</dt>
                <dd>${model.inputPrice} / 1M</dd>
              </div>
              <div>
                <dt>Output</dt>
                <dd>${model.outputPrice} / 1M</dd>
              </div>
              <div>
                <dt>Context</dt>
                <dd>{model.context >= 1_000_000 ? `${(model.context / 1_000_000).toFixed(model.context % 1_000_000 ? 2 : 0)}M` : `${Math.round(model.context / 1000)}K`} tokens</dd>
              </div>
              <div title={`About ${EST_IN.toLocaleString()} input and ${EST_OUT.toLocaleString()} output tokens per check-in`}>
                <dt>Est. cost</dt>
                <dd>
                  ≈ {usd(est, est! < 0.01 ? 4 : 3)} / decision{perDay != null ? ` · ≈ ${usd(perDay, 2)}/day` : ''}
                </dd>
              </div>
            </dl>
          )}
          {overShare !== null && (
            <div className="callout">
              At about {usd(est, 3)} a decision this model uses its {usd(sk!.perAgentDailyUsd, 2)} daily share in roughly {overShare} decisions, then waits until 00:00 UTC. A less expensive model thinks all day.
            </div>
          )}

          <Field
            label={
              <>
                <span>Strategy</span>
                <span className="faint" style={{ fontWeight: 400 }}>
                  {f.strategy.length}/5000
                </span>
              </>
            }
            htmlFor="af-strategy"
            error={errors.strategy}
          >
            <div className="chips" style={{ marginBottom: 4 }}>
              {TEMPLATES.map((t) => (
                <button key={t.name} type="button" className="chip" onClick={() => set('strategy', t.text)}>
                  {t.name}
                </button>
              ))}
            </div>
            <textarea id="af-strategy" className="input" rows={6} maxLength={5000} value={f.strategy} placeholder="How should it trade? What markets, setups, risk per trade, when to stay flat…" onChange={(e) => set('strategy', e.target.value)} />
          </Field>
          <label className="toggle">
            <input type="checkbox" checked={f.strategyPublic} onChange={(e) => set('strategyPublic', e.target.checked)} />
            <span>
              Show the strategy publicly
              <div className="faint" style={{ fontSize: 12 }}>
                If off, only its sha256 hash is published, so you can still prove later what it was told.
              </div>
            </span>
          </label>

          <Field label="Markets" error={errors.markets} hint="Hyperliquid USDC perpetuals it may trade.">
            <div className="chips">
              {(cfg?.markets ?? []).map((c) => {
                const on = f.markets.includes(c);
                return (
                  <button key={c} type="button" className="chip" aria-pressed={on} onClick={() => set('markets', on ? f.markets.filter((x) => x !== c) : [...f.markets, c])}>
                    {c}
                  </button>
                );
              })}
            </div>
          </Field>

          <div className="grid cols-2" style={{ gap: 16 }}>
            <Field label={<><span>Max leverage</span><b className="num">{f.maxLeverage}x</b></>} htmlFor="af-lev" error={errors.maxLeverage} hint="Hyperliquid's own per-market limit also applies.">
              <input id="af-lev" className="range" type="range" min={1} max={cfg?.maxLeverage ?? 10} step={1} value={f.maxLeverage} onChange={(e) => set('maxLeverage', Number(e.target.value))} />
            </Field>
            <Field label="Thinks" hint="Stops and take-profits keep working in between.">
              <div className="input static">Every {interval} minutes, and when you message it</div>
            </Field>
          </div>
          {feeOn && cfg && (
            <EntryFee
              cfg={cfg}
              payer={payer}
              onChange={(p) => {
                setPayer(p);
                setErrors((e) => ({ ...e, payer: undefined, form: undefined }));
              }}
              error={errors.payer}
            />
          )}
          {!edit && !feeOn && cfg?.challenge && (
            <p className="note" style={{ margin: 0 }}>
              The agent enters the challenge: reach +{cfg.challenge.targetPct}% before −{cfg.challenge.maxLossPct}%, with no time limit. If it fails, it stops for good.
            </p>
          )}
          {!edit && (
            <p className="note" style={{ margin: 0 }}>
              Models run through OpenRouter. Trades are paper at live Hyperliquid prices against the live order book, with Hyperliquid fees and hourly funding. The agent, every decision and every fill are recorded on Hedera.
            </p>
          )}
        </form>
      )}
    </Modal>
  );
}
