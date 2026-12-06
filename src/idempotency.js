// Idempotency for the paid report endpoint: retry-safe purchases.
//
// The flaw this fixes: an x402 client that retries a purchase re-signs a
// FRESH payment (the Hedera exact scheme generates a new transaction id
// at signing time), so without idempotency the endpoint verified and
// settled the retry as a second purchase: the buyer was charged twice
// for one report and the ledger gained a second revenue row.
//
// Two dedupe signals, both used:
//
//   1. The standard `Idempotency-Key` request header. The purchase is
//      scoped to (payer, report id, key): the first paid request settles
//      and records; a retry with the same key returns the stored report
//      WITHOUT a second settlement and without a second revenue row.
//      This is the signal that catches re-signed retries, and it is the
//      one the 402 advertises (PaymentRequired.extensions.idempotency
//      and accepts[0].extra.idempotency).
//
//   2. The payment's own transaction id, extracted from the signed
//      transaction bytes in the payment payload before any facilitator
//      call. A byte-identical payload replay carries the same
//      transaction id, so it dedupes even when the client sent no key.
//
// Records live in idempotency.json next to the ledger, deliberately NOT
// in the ledger itself: a replay must not add ledger rows, and the hash
// chain stays a pure record of money that actually moved. The store is
// read from disk on every lookup and written through on every record,
// so the file on disk is always the source of truth.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export class IdempotencyStore {
  constructor(ledgerDir) {
    this.path = join(ledgerDir, "idempotency.json");
  }

  #load() {
    if (!existsSync(this.path)) return { byKey: {}, byTxId: {} };
    try {
      const data = JSON.parse(readFileSync(this.path, "utf8"));
      return { byKey: data.byKey || {}, byTxId: data.byTxId || {} };
    } catch {
      return { byKey: {}, byTxId: {} };
    }
  }

  #save(data) {
    writeFileSync(this.path, JSON.stringify(data, null, 2) + "\n");
  }

  static compositeKey(payer, reportId, key) {
    return `${payer}|${reportId}|${key}`;
  }

  /** The completed purchase recorded for (payer, report, key), if any. */
  findByKey(payer, reportId, key) {
    if (!key) return null;
    return this.#load().byKey[IdempotencyStore.compositeKey(payer, reportId, key)] || null;
  }

  /** The completed purchase that settled as transaction txId, if any. */
  findByTxId(txId) {
    if (!txId) return null;
    return this.#load().byTxId[txId] || null;
  }

  /**
   * Record a completed purchase. Called once, after settlement and the
   * review, with everything a replay needs to answer identically: the
   * memo itself, the settle result (echoed in the replay's
   * PAYMENT-RESPONSE header) and the fee's ledger seq.
   */
  record({ key = null, payer, reportId, txId, feeSeq, settle = null, memo }) {
    const data = this.#load();
    const entry = {
      key,
      payer,
      report_id: reportId,
      tx_id: txId,
      fee_seq: feeSeq,
      settled_at: new Date().toISOString(),
      settle,
      memo,
    };
    if (key) data.byKey[IdempotencyStore.compositeKey(payer, reportId, key)] = entry;
    if (txId) data.byTxId[txId] = entry;
    this.#save(data);
    return entry;
  }
}

/**
 * The transaction id inside a Hedera exact-scheme payment payload, or
 * null when the payload carries no parseable signed transaction (mock
 * payloads, other schemes, garbage). The id is fixed at signing time,
 * TransactionId.generate in the client scheme, so a byte-identical
 * replay extracts the same id, while a re-signed retry extracts a new
 * one (which is exactly why the Idempotency-Key signal also exists).
 * Best-effort by design: any failure answers null and the caller falls
 * back to the other signal.
 */
export async function extractPaymentTxId(paymentPayload) {
  const transaction = paymentPayload?.payload?.transaction;
  if (typeof transaction !== "string" || !transaction) return null;
  try {
    const { Transaction } = await import("@hashgraph/sdk");
    const tx = Transaction.fromBytes(Buffer.from(transaction, "base64"));
    return tx.transactionId?.toString() || null;
  } catch {
    return null;
  }
}
