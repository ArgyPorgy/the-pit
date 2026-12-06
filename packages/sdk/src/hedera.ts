import { X402_VERSION, type PaymentPayload, type PaymentRequirements } from '@pit/core';
import type { PaymentSigner } from './x402';

/**
 * x402 `exact` scheme on Hedera (cryptoTransfer), as Blocky402 implements it:
 * the client builds a TransferTransaction whose transaction ID is generated for the
 * facilitator's fee-payer account (`requirements.extra.feePayer`), moves exactly `amount`
 * of `asset` (HBAR "0.0.0" in tinybars, or an HTS token id) from the payer to `payTo`,
 * signs it with the payer key, and sends the base64 bytes. The facilitator co-signs as fee
 * payer and submits it.
 */
export class HederaSigner implements PaymentSigner {
  readonly network: string;
  readonly address: string;
  constructor(
    private accountId: string,
    private privateKey: string,
    network: 'hedera:testnet' | 'hedera:mainnet' = 'hedera:testnet',
  ) {
    this.network = network;
    this.address = accountId;
  }

  async sign(req: PaymentRequirements): Promise<PaymentPayload> {
    const sdk = await import('@hashgraph/sdk');
    const feePayer = req.extra?.feePayer;
    if (typeof feePayer !== 'string') throw new Error('PaymentRequirements.extra.feePayer is required for Hedera');
    const key = this.privateKey.startsWith('302')
      ? sdk.PrivateKey.fromStringDer(this.privateKey)
      : this.privateKey.startsWith('0x')
        ? sdk.PrivateKey.fromStringECDSA(this.privateKey.slice(2))
        : sdk.PrivateKey.fromStringED25519(this.privateKey);
    const client = req.network === 'hedera:mainnet' ? sdk.Client.forMainnet() : sdk.Client.forTestnet();
    const amount = BigInt(req.amount);
    // Five nodes, not the whole network: one signed copy per node, and the header must stay small.
    const tx = new sdk.TransferTransaction().setTransactionId(sdk.TransactionId.generate(feePayer)).setNodeAccountIds([3, 4, 5, 6, 7].map((n) => new sdk.AccountId(n)));
    if (req.asset === '0.0.0') {
      tx.addHbarTransfer(this.accountId, sdk.Hbar.fromTinybars((-amount).toString())).addHbarTransfer(req.payTo, sdk.Hbar.fromTinybars(amount.toString()));
    } else {
      tx.addTokenTransfer(req.asset, this.accountId, -amount).addTokenTransfer(req.asset, req.payTo, amount);
    }
    const frozen = await tx.freezeWith(client).sign(key);
    const transaction = Buffer.from(frozen.toBytes()).toString('base64');
    client.close();
    return { x402Version: X402_VERSION, accepted: req, payload: { transaction } };
  }
}
