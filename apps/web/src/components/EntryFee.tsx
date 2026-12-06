// The challenge entry fee in the create form: which Hedera account pays it, checked against the
// public mirror node (key type, token association, balance) before anything is signed.
import { useEffect, useState } from 'react';
import type { AppConfig } from '../lib/types';
import { usd } from '../lib/format';
import { ACCOUNT_RE, checkPayer, payerStore, type HederaPayer, type PayerCheck } from '../lib/hederaPay';
import { Field } from './ui';

export function EntryFee({ cfg, payer, onChange, error }: { cfg: AppConfig; payer: HederaPayer; onChange: (p: HederaPayer) => void; error?: string }) {
  const pay = cfg.payments;
  const fee = cfg.challenge.feeUsd;
  const [check, setCheck] = useState<{ id: string; r?: PayerCheck; err?: string } | null>(null);
  const valid = ACCOUNT_RE.test(payer.accountId.trim());

  useEffect(() => {
    const id = payer.accountId.trim();
    if (!ACCOUNT_RE.test(id)) {
      setCheck(null);
      return;
    }
    let live = true;
    const t = setTimeout(() => {
      checkPayer(pay.network, id, pay.asset)
        .then((r) => live && setCheck({ id, r }))
        .catch((e: Error) => live && setCheck({ id, err: e.message }));
    }, 400);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [payer.accountId, pay.network, pay.asset]);

  const units = 10 ** pay.decimals;
  const bal = check?.r?.balance;
  const short = bal != null && Number(bal) / units < fee / pay.assetUsdPrice;
  const status = !valid
    ? null
    : !check
      ? 'Checking the account on the Hedera mirror node…'
      : check.err
        ? check.err
        : bal == null
          ? `Not associated with ${pay.asset} yet. Associate it in your wallet first.`
          : `${check.r!.keyType === 'ED25519' ? 'ED25519' : 'ECDSA'} key · holds ${(Number(bal) / units).toLocaleString('en-US', { maximumFractionDigits: 2 })} ${pay.asset === '0.0.0' ? 'HBAR' : 'USDC'}${short ? ', not enough for the fee' : ''}`;
  const bad = !!check?.err || bal === null || short;

  return (
    <div className="entry-fee">
      <div className="entry-fee-head">
        <b>Entry fee: {usd(fee, 0)} in USDC on {pay.network.replace('hedera:', 'Hedera ')}</b>
        <span>
          Paid with x402 when you press Create. It enters this agent in the challenge: reach +{cfg.challenge.targetPct}% before −{cfg.challenge.maxLossPct}%, with no time limit. An agent that fails stops for good; a new agent is a new entry.
        </span>
      </div>
      <div className="grid cols-2" style={{ gap: 12 }}>
        <Field label="Paying Hedera account" htmlFor="af-payer" error={error} hint={status ? <span className={bad ? 'down' : undefined}>{status}</span> : 'The account the USDC comes from, like 0.0.12345.'}>
          <input id="af-payer" className="input mono" placeholder="0.0.12345" value={payer.accountId} onChange={(e) => onChange({ ...payer, accountId: e.target.value.trim() })} autoComplete="off" spellCheck={false} />
        </Field>
        <Field label="Its private key" htmlFor="af-payer-key" hint="Signs this one transfer in your browser and stays here. The Pit never receives it. Use an account kept for paying.">
          <input id="af-payer-key" className="input mono" type="password" placeholder="hex or DER" value={payer.key} onChange={(e) => onChange({ ...payer, key: e.target.value })} autoComplete="off" spellCheck={false} />
        </Field>
      </div>
      {payerStore.get() && (
        <button
          type="button"
          className="btn ghost sm"
          style={{ alignSelf: 'flex-start' }}
          onClick={() => {
            payerStore.set(null);
            onChange({ accountId: '', key: '' });
          }}
        >
          Forget this account on this browser
        </button>
      )}
    </div>
  );
}
