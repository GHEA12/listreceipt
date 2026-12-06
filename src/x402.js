// The payment rail: how the desk receives fees and buys checks.
//
// This replaces ListGuard's Telegraph/Sepolia escrow rail with x402 on
// Hedera (exact scheme, hedera:testnet), per the verified foundation
// facts: facilitators Blocky402 testnet (primary) and x402.org (fallback),
// package @x402/hedera 2.32.0, asset HBAR (0.0.0, no token association).
//
// Three implementations behind one interface:
//   MockRail: settles instantly in-process and writes ledger rows in
//              exactly the live shape (mode: "mock", mock-labelled
//              HashScan links). Used until the agent account exists.
//   LiveRail, the real flow: createClientHederaSigner + ExactHederaScheme
//              + wrapFetchWithPayment; the client never calls the
//              facilitator directly. Lazily imports the @x402 packages so
//              mock mode needs no install and no network.
//   ReceiveOnlyRail, the public demo's live flavour: the revenue leg is
//              real (the report endpoint verifies and settles the buyer's
//              payment through the facilitator, and this rail records the
//              settled transaction as a live row), while the spend leg
//              stays in-process through MockRail, the desk holds no key
//              and makes no payments. Receiving never needs the agent's
//              private key: settlement is the buyer's signed payload,
//              submitted by the facilitator.
//
// In BOTH modes the spend caps are enforced here, before any payment is
// made, the same posture as ListGuard's client (refuse before signing).

import { Ledger, hashscanTxUrl } from "./ledger.js";
import { config, isMockAccount } from "./config.js";

export class SpendCapError extends Error {}

function enforceCaps(cfg, ledger, amountTinybar, label) {
  if (amountTinybar > cfg.maxPerCheckTinybar) {
    throw new SpendCapError(`${label} priced at ${amountTinybar} tinybar exceeds the per-check cap of ${cfg.maxPerCheckTinybar}. Nothing was paid.`);
  }
  const today = ledger.checkSpentTodayTinybar();
  if (today + amountTinybar > cfg.maxPerDayTinybar) {
    throw new SpendCapError(`Daily check spend ${today} + ${amountTinybar} tinybar exceeds the daily cap of ${cfg.maxPerDayTinybar}. Nothing was paid.`);
  }
}

export class MockRail {
  constructor(cfg = config, ledger = new Ledger(cfg.ledgerDir)) {
    this.cfg = cfg;
    this.ledger = ledger;
    this.counter = 0;
  }

  #mockTxId() {
    this.counter += 1;
    const secs = Math.floor(Date.now() / 1000);
    return `${this.cfg.agentAccount}@${secs}.${String(this.counter).padStart(9, "0")}`;
  }

  #record(kind, direction, counterparty, amountTinybar, purpose) {
    const txId = this.#mockTxId();
    return this.ledger.append({
      kind,
      direction,
      mode: "mock",
      counterparty,
      amount_tinybar: amountTinybar,
      purpose,
      tx_id: txId,
      hashscan_url: hashscanTxUrl(txId),
      hashscan_mock: true, // mock link: no such transaction exists on HashScan yet
    });
  }

  /** The revenue leg: a client pays the desk for a verification report. */
  async receiveWorkPayment({ from, amountTinybar, purpose }) {
    return this.#record("revenue", "in", from, amountTinybar, purpose);
  }

  /** The spend leg: the desk buys one check from a provider. Caps first. */
  async buyCheck({ checkId, provider, amountTinybar }) {
    enforceCaps(this.cfg, this.ledger, amountTinybar, `Check ${checkId}`);
    return this.#record("cost", "out", provider.account, amountTinybar, `check:${checkId} via ${provider.name}`);
  }
}

export class LiveRail {
  constructor(cfg = config, ledger = new Ledger(cfg.ledgerDir)) {
    if (isMockAccount(cfg.agentAccount) || !cfg.agentPrivateKey) {
      throw new Error(
        "Live mode needs the agent's own Hedera account: set LISTRECEIPT_AGENT_ACCOUNT and " +
        "LISTRECEIPT_AGENT_PRIVATE_KEY (account created at portal.hedera.com during the event). " +
        "Until then, run with LISTRECEIPT_MODE=mock.",
      );
    }
    this.cfg = cfg;
    this.ledger = ledger;
    this.clientPromise = null;
  }

  // The client pattern from the verified brief, against the installed
  // @x402/hedera 2.32.0 API: createClientHederaSigner returns a bare
  // signer ({ accountId, createPartiallySignedTransferTransaction });
  // the ExactHederaScheme wraps it, and an x402Client from @x402/core
  // holds the registration and the spend controls. wrapFetchWithPayment
  // then does the 402 -> sign -> retry dance; settlement runs through
  // the configured facilitator and the client never calls it directly.
  async #client() {
    if (!this.clientPromise) {
      this.clientPromise = (async () => {
        const { PrivateKey } = await import("@hashgraph/sdk");
        const { createClientHederaSigner, ExactHederaScheme } = await import("@x402/hedera");
        const { x402Client } = await import("@x402/core/client");
        const { wrapFetchWithPayment } = await import("@x402/fetch");
        const signer = createClientHederaSigner(
          this.cfg.agentAccount,
          PrivateKey.fromStringECDSA(this.cfg.agentPrivateKey),
          { network: this.cfg.network },
        );
        const client = new x402Client();
        client.register("hedera:*", new ExactHederaScheme(signer));
        client.setSpendControls({
          allowedAssets: [{ network: this.cfg.network, asset: this.cfg.asset, maxAmountPerPayment: String(this.cfg.maxPerCheckTinybar) }],
        });
        return { signer, paidFetch: wrapFetchWithPayment(fetch, client) };
      })();
    }
    return this.clientPromise;
  }

  async buyCheck({ checkId, provider, amountTinybar, endpoint }) {
    enforceCaps(this.cfg, this.ledger, amountTinybar, `Check ${checkId}`);
    if (!endpoint) throw new Error(`Live mode: no x402 endpoint configured for provider ${provider.name}.`);
    const { paidFetch } = await this.#client();
    // Explicit 120s ceiling on the whole 402 -> sign -> settle dance:
    // the first live attempt hung ~5 minutes and died on undici's default
    // headers timeout with no sign of which stage stalled. The stub logs
    // its own stages (verify/settle capped at 30s each), so a stall now
    // shows up on one side or the other.
    const fetchStarted = Date.now();
    console.log(`[rail] stage: paid fetch -> ${endpoint} (facilitator ${this.cfg.facilitatorName}, timeout 120000ms)`);
    const res = await paidFetch(endpoint, { method: "GET", headers: { Accept: "application/json" }, signal: AbortSignal.timeout(120000) });
    console.log(`[rail] stage: provider answered HTTP ${res.status} in ${Date.now() - fetchStarted}ms`);
    if (!res.ok) throw new Error(`Provider ${provider.name} answered ${res.status} after payment.`);
    const settleHeader = res.headers.get("PAYMENT-RESPONSE") || res.headers.get("X-PAYMENT-RESPONSE");
    let txId = "unknown";
    if (settleHeader) {
      try { txId = JSON.parse(Buffer.from(settleHeader, "base64").toString("utf8"))?.transaction || txId; } catch { /* keep fallback */ }
    }
    const row = this.ledger.append({
      kind: "cost",
      direction: "out",
      mode: "live",
      counterparty: provider.account,
      amount_tinybar: amountTinybar,
      purpose: `check:${checkId} via ${provider.name}`,
      tx_id: txId,
      hashscan_url: hashscanTxUrl(txId),
      hashscan_mock: false,
      facilitator: this.cfg.facilitator.url,
    });
    return { payment: row, body: await res.json().catch(() => ({})) };
  }

  /**
   * The revenue leg, live mode. The desk's own x402-protected report
   * endpoint (src/server.js) is the resource server here: it verifies
   * and settles the client's payment through the facilitator first
   * (the same /verify -> /settle split the stub provider uses), then
   * hands the settled transaction to the rail to record. The row is
   * written from the settle result, so it carries the real transaction
   * id and HashScan link.
   */
  async receiveWorkPayment({ from, amountTinybar, purpose, txId }) {
    if (!txId) {
      throw new Error(
        "Live revenue: no settled transaction id. The report endpoint must settle the client's " +
        "payment through the facilitator before the rail records it.",
      );
    }
    return this.ledger.append({
      kind: "revenue",
      direction: "in",
      mode: "live",
      counterparty: from,
      amount_tinybar: amountTinybar,
      purpose,
      tx_id: txId,
      hashscan_url: hashscanTxUrl(txId),
      hashscan_mock: false,
      facilitator: this.cfg.facilitator.url,
    });
  }
}

export class ReceiveOnlyRail extends MockRail {
  constructor(cfg = config, ledger = new Ledger(cfg.ledgerDir)) {
    if (isMockAccount(cfg.agentAccount)) {
      throw new Error(
        "Receive-only live mode needs the agent's own Hedera account for payTo: set " +
        "LISTRECEIPT_AGENT_ACCOUNT (account created at portal.hedera.com during the event). " +
        "No private key is needed, or accepted, in this mode.",
      );
    }
    super(cfg, ledger);
  }

  /**
   * The revenue leg, receive-only live mode. Identical recording to
   * LiveRail.receiveWorkPayment: the row is written from the settle
   * result the report endpoint obtained through the facilitator, so it
   * carries the real transaction id and HashScan link, but reached
   * without the agent key ever being present in this process.
   * buyCheck is inherited from MockRail: the spend side is disabled as a
   * live payment rail, so check purchases settle in-process and their
   * rows stay mock-labelled.
   */
  async receiveWorkPayment({ from, amountTinybar, purpose, txId }) {
    if (!txId) {
      throw new Error(
        "Receive-only live revenue: no settled transaction id. The report endpoint must settle " +
        "the client's payment through the facilitator before the rail records it.",
      );
    }
    return this.ledger.append({
      kind: "revenue",
      direction: "in",
      mode: "live",
      counterparty: from,
      amount_tinybar: amountTinybar,
      purpose,
      tx_id: txId,
      hashscan_url: hashscanTxUrl(txId),
      hashscan_mock: false,
      facilitator: this.cfg.facilitator.url,
    });
  }
}

export function createRail(cfg = config) {
  const ledger = new Ledger(cfg.ledgerDir);
  if (cfg.mode === "live") return new LiveRail(cfg, ledger);
  if (cfg.mode === "receive") return new ReceiveOnlyRail(cfg, ledger);
  return new MockRail(cfg, ledger);
}
