// Pays an x402 `exact` requirement on Hedera from the browser, the way Blocky402 settles it:
// a TransferTransaction whose id is generated for the facilitator's fee payer, moving exactly
// `amount` of `asset` from the payer to `payTo`, signed here with the payer's key. The signed
// bytes go to The Pit in the PAYMENT-SIGNATURE header; the facilitator co-signs as fee payer and
// submits it. The key never leaves this browser. @hashgraph/sdk loads only when someone pays.

export interface PaymentRequirements {
  scheme: 'exact';
  network: string;
  amount: string;
  asset: string;
  payTo: string;
  maxTimeoutSeconds: number;
  extra?: Record<string, unknown>;
}

export interface PaymentRequired {
  x402Version: number;
  error?: string;
  resource: { url: string; description?: string };
  accepts: PaymentRequirements[];
}

export interface HederaPayer {
  accountId: string;
  key: string;
}

const STORE = 'pit.hederaPayer';
const MIRROR: Record<string, string> = {
  'hedera:mainnet': 'https://mainnet-public.mirrornode.hedera.com',
  'hedera:testnet': 'https://testnet.mirrornode.hedera.com',
};
export const ACCOUNT_RE = /^0\.0\.\d{1,12}$/;

export const payerStore = {
  get(): HederaPayer | null {
    try {
      const p = JSON.parse(localStorage.getItem(STORE) ?? 'null') as HederaPayer | null;
      return p && ACCOUNT_RE.test(p.accountId) && p.key ? p : null;
    } catch {
      return null;
    }
  },
  set(p: HederaPayer | null) {
    if (p) localStorage.setItem(STORE, JSON.stringify(p));
    else localStorage.removeItem(STORE);
  },
};

export interface PayerCheck {
  keyType: 'ECDSA_SECP256K1' | 'ED25519' | null;
  publicKey: string | null;
  /** Atomic units of the asset; null if the account isn't associated with it. */
  balance: bigint | null;
}

/** Reads the account's key type and its balance of `asset` from the public mirror node. */
export async function checkPayer(network: string, accountId: string, asset: string): Promise<PayerCheck> {
  const base = MIRROR[network];
  if (!base) throw new Error(`Paying on ${network} isn't supported in the browser.`);
  const acct = await fetch(`${base}/api/v1/accounts/${accountId}`, { signal: AbortSignal.timeout(10_000) });
  if (acct.status === 404) throw new Error(`${accountId} doesn't exist on ${network.replace('hedera:', 'Hedera ')}.`);
  if (!acct.ok) throw new Error(`The Hedera mirror node answered ${acct.status}.`);
  const a = (await acct.json()) as { key?: { _type?: string; key?: string } | null; balance?: { balance?: number } };
  const keyType = a.key?._type === 'ECDSA_SECP256K1' || a.key?._type === 'ED25519' ? a.key._type : null;
  let balance: bigint | null;
  if (asset === '0.0.0') balance = BigInt(a.balance?.balance ?? 0);
  else {
    const t = await fetch(`${base}/api/v1/accounts/${accountId}/tokens?token.id=${asset}`, { signal: AbortSignal.timeout(10_000) });
    const tj = t.ok ? ((await t.json()) as { tokens?: { balance: number }[] }) : { tokens: [] };
    balance = tj.tokens?.length ? BigInt(tj.tokens[0]!.balance) : null;
  }
  return { keyType, publicKey: a.key?.key ?? null, balance };
}

function toBase64(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

function base64Json(value: unknown): string {
  return toBase64(new TextEncoder().encode(JSON.stringify(value)));
}

/** Signs the transfer and returns the PAYMENT-SIGNATURE header value. */
export async function signHederaPayment(req: PaymentRequirements, payer: HederaPayer): Promise<string> {
  const feePayer = req.extra?.feePayer;
  if (typeof feePayer !== 'string') throw new Error('The payment requirements name no Hedera fee payer.');
  const check = await checkPayer(req.network, payer.accountId, req.asset);
  if (!check.keyType) throw new Error(`${payer.accountId} has a key type this page can't sign for (only single ECDSA or ED25519 keys).`);
  const amount = BigInt(req.amount);
  if (check.balance === null) throw new Error(`${payer.accountId} isn't associated with ${req.asset}. Associate the token first.`);
  if (check.balance < amount) throw new Error(`${payer.accountId} holds less than the fee.`);

  const sdk = await import('@hashgraph/sdk');
  const raw = payer.key.trim();
  let key;
  try {
    key = raw.startsWith('302')
      ? sdk.PrivateKey.fromStringDer(raw)
      : check.keyType === 'ECDSA_SECP256K1'
        ? sdk.PrivateKey.fromStringECDSA(raw.replace(/^0x/, ''))
        : sdk.PrivateKey.fromStringED25519(raw.replace(/^0x/, ''));
  } catch {
    throw new Error("That private key couldn't be read. Paste it as hex or DER.");
  }
  if (check.publicKey && key.publicKey.toStringRaw().toLowerCase() !== check.publicKey.toLowerCase()) {
    throw new Error(`That private key doesn't belong to ${payer.accountId}.`);
  }
  const client = req.network === 'hedera:mainnet' ? sdk.Client.forMainnet() : sdk.Client.forTestnet();
  try {
    // Five nodes, not the whole network: one signed copy per node, and the header must stay small.
    const tx = new sdk.TransferTransaction().setTransactionId(sdk.TransactionId.generate(feePayer)).setNodeAccountIds([3, 4, 5, 6, 7].map((n) => new sdk.AccountId(n)));
    if (req.asset === '0.0.0') {
      tx.addHbarTransfer(payer.accountId, sdk.Hbar.fromTinybars((-amount).toString())).addHbarTransfer(req.payTo, sdk.Hbar.fromTinybars(amount.toString()));
    } else {
      tx.addTokenTransfer(req.asset, payer.accountId, -Number(amount)).addTokenTransfer(req.asset, req.payTo, Number(amount));
    }
    const signed = await tx.freezeWith(client).sign(key);
    return base64Json({ x402Version: 2, accepted: req, payload: { transaction: toBase64(signed.toBytes()) } });
  } finally {
    client.close();
  }
}
