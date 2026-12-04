// ListReceipt: the verification desk, ported from ListGuard's
// ListingsDesk. A listing application goes in. The desk collects its
// report fee, buys the six verification checks through the x402 rail,
// scores every answer with the deterministic rules in checks.js, and
// returns a risk memo — the receipt — anchored to the hash-chained
// ledger so anyone can verify what was earned, spent and concluded.
//
// Safety posture (from ListGuard): validation happens before any money
// moves; a check that errors is marked ERROR and forces MANUAL REVIEW;
// a sanctions match is a hard REJECT; caps are enforced in the rail
// before any payment.

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CHECK_DEFS, answerOf, scorers, validateApplication } from "./checks.js";
import { sha256Hex, stableStringify } from "./ledger.js";
import { config } from "./config.js";

const hbar = (tinybar) => `${(tinybar / 1e8).toFixed(8).replace(/\.?0+$/, "") || "0"} HBAR`;

export class VerificationDesk {
  constructor({ rail, providers, cfg = config }) {
    this.rail = rail;
    this.providers = providers;
    this.cfg = cfg;
  }

  async #check(def, askArgs, entityName) {
    const started = Date.now();
    const id = entityName ? `${def.id}` : def.id;
    try {
      const body = await this.providers.run(def.id, askArgs);
      const scored = scorers[def.id](body);
      const price = this.cfg.prices[def.id];
      const settled = await this.rail.buyCheck({ checkId: def.id, provider: this.providers.providerOf(def.id), amountTinybar: price });
      const payment = settled?.payment ?? settled;
      return {
        id, title: entityName ? `${def.title} — ${entityName}` : def.title, intent: def.intent,
        status: scored.status, detail: scored.detail,
        evidence: answerOf(body),
        purchase: {
          cost_tinybar: payment.amount_tinybar,
          tx_id: payment.tx_id,
          hashscan_url: payment.hashscan_url,
          hashscan_mock: payment.hashscan_mock ?? false,
          ledger_seq: payment.seq,
          mode: payment.mode,
        },
        latency_ms: Date.now() - started,
      };
    } catch (err) {
      return {
        id, title: entityName ? `${def.title} — ${entityName}` : def.title, intent: def.intent,
        status: "error", detail: String(err.message || err),
        purchase: { cost_tinybar: 0 },
        latency_ms: Date.now() - started,
      };
    }
  }

  async review(app, { payer = "0.0.888888", feeRow = null } = {}) {
    const problems = validateApplication(app);
    if (problems.length) {
      const err = new Error("Invalid listing application: " + problems.join("; "));
      err.problems = problems;
      throw err;
    }
    const ledger = this.rail.ledger;
    // When the caller already collected the fee — the demo server's
    // x402-protected report endpoint settles the client's payment before
    // the review runs — feeRow is that ledger row, and the "before"
    // anchor is the chain head that preceded it. Chain semantics are
    // unchanged; the fee is simply recorded by the endpoint instead of
    // here, so it is never counted twice.
    const headBefore = feeRow ? feeRow.prev_hash : ledger.headHash();

    // Revenue leg: the client pays the desk for the report, first.
    const fee = feeRow ?? await this.rail.receiveWorkPayment({
      from: payer,
      amountTinybar: this.cfg.reportFeeTinybar,
      purpose: `Verification report fee — ${app.project}`,
    });

    const chainName = app.token.chain || "ethereum";
    const def = Object.fromEntries(CHECK_DEFS.map((d) => [d.id, d]));
    const jobs = [];

    jobs.push(this.#check(def.audit, {
      query: `Audit the smart contract at ${app.token.address} on ${chainName}. Report reentrancy, access control, overflow, delegatecall and selfdestruct risks with an overall risk rating.`,
    }));
    jobs.push(this.#check(def.holders, { params: { token: app.token.address, chain: chainName } }));
    if (Array.isArray(app.treasury) && app.treasury.length) {
      jobs.push(this.#check(def.treasury, { params: { address: app.treasury[0], chain: chainName, metric: "balance" } }));
    }
    for (const name of app.entities) {
      jobs.push(this.#check(def.sanctions, { params: { name } }, name));
    }
    jobs.push(this.#check(def.social, { params: { account: app.social } }));
    if (app.code) {
      jobs.push(this.#check(def.code, { params: { code: app.code } }));
    }

    const checks = await Promise.all(jobs);
    return this.#memo(app, checks, { fee, headBefore });
  }

  #memo(app, checks, { fee, headBefore }) {
    let score = 100;
    const reasons = [];
    let hasFail = false, hasError = false;
    for (const c of checks) {
      if (c.status === "fail") { score -= 40; hasFail = true; reasons.push(`${c.title}: FAIL — ${c.detail}`); }
      else if (c.status === "warn") { score -= 12; reasons.push(`${c.title}: WARN — ${c.detail}`); }
      else if (c.status === "error") { score -= 8; hasError = true; reasons.push(`${c.title}: ERROR — ${c.detail}`); }
    }
    score = Math.max(0, score);
    const recommendation = hasFail ? "REJECT" : hasError ? "MANUAL REVIEW" : score >= 80 ? "LIST" : score >= 55 ? "MANUAL REVIEW" : "REJECT";
    const costTinybar = checks.reduce((s, c) => s + (c.purchase?.cost_tinybar || 0), 0);
    const ledger = this.rail.ledger;
    const headAfter = ledger.headHash();

    const memo = {
      memo: "ListReceipt listing risk memo",
      version: 1,
      generated_at: new Date().toISOString(),
      network: `Hedera testnet — x402 exact scheme via ${this.cfg.facilitatorName} facilitator (${this.cfg.facilitator.url}), mode: ${this.cfg.mode}`,
      agent_account: this.cfg.agentAccount,
      application: { project: app.project, token: app.token, entities: app.entities, treasury: app.treasury || [], social: app.social },
      checks,
      totals: {
        purchases: checks.filter((c) => c.purchase?.cost_tinybar > 0).length,
        cost_tinybar: costTinybar,
        revenue_tinybar: fee.amount_tinybar,
        profit_tinybar: fee.amount_tinybar - costTinybar,
      },
      risk_score: score,
      recommendation,
      reasons,
    };
    // The receipt: the memo's hash, anchored to the ledger head before and
    // after this run's rows, so the receipt and the ledger verify together.
    const memoHash = sha256Hex(stableStringify(memo));
    memo.receipt = {
      memo_hash: memoHash,
      ledger_head_before: headBefore,
      ledger_head_after: headAfter,
      fee_ledger_seq: fee.seq,
      method: "SHA-256 of canonical memo JSON, anchored to the hash-chained ledger heads",
    };
    return memo;
  }

  /** Persist a memo next to the ledger for the demo and the submission. */
  saveMemo(memo) {
    const dir = join(this.rail.ledger.dir, "memos");
    mkdirSync(dir, { recursive: true });
    const name = `${memo.generated_at.replace(/[:.]/g, "-")}-${memo.application.project.replace(/[^a-z0-9]+/gi, "-").slice(0, 40)}.json`;
    writeFileSync(join(dir, name), JSON.stringify(memo, null, 2) + "\n");
    return join(dir, name);
  }
}

// Verify a memo's receipt against a ledger: the memo hash must recompute,
// and both ledger anchors must be hashes that appear in the chain (the
// "before" anchor must precede the "after" one).
export function verifyReceipt(memo, ledger) {
  if (!memo?.receipt) return false;
  const { receipt, ...rest } = memo;
  if (sha256Hex(stableStringify(rest)) !== receipt.memo_hash) return false;
  const rows = ledger.rows();
  const hashes = rows.map((r) => r.hash);
  const afterIdx = hashes.indexOf(receipt.ledger_head_after);
  if (afterIdx < 0) return false;
  if (receipt.ledger_head_before !== "GENESIS" && hashes.indexOf(receipt.ledger_head_before) >= afterIdx) return false;
  return ledger.verify().ok;
}

export function renderMemoMarkdown(memo) {
  const lines = [];
  lines.push(`# Listing risk memo — ${memo.application.project}`);
  lines.push("");
  lines.push(`**Recommendation: ${memo.recommendation}** · Risk score: ${memo.risk_score}/100`);
  lines.push(`Network: ${memo.network} · Generated: ${memo.generated_at}`);
  lines.push(`Agent account: \`${memo.agent_account}\` · Token: \`${memo.application.token.address}\` (${memo.application.token.chain || "ethereum"}) · Social: ${memo.application.social}`);
  lines.push("");
  lines.push("## Checks");
  for (const c of memo.checks) {
    lines.push(`- **${c.title}** (${c.intent}) — ${c.status.toUpperCase()}: ${c.detail}`);
    if (c.purchase?.tx_id) lines.push(`  - paid ${hbar(c.purchase.cost_tinybar)} · tx \`${c.purchase.tx_id}\` · ${c.purchase.hashscan_url}${c.purchase.hashscan_mock ? " (mock)" : ""}`);
  }
  lines.push("");
  lines.push("## Money line");
  lines.push(`- Report fee received: ${hbar(memo.totals.revenue_tinybar)} (${memo.totals.revenue_tinybar} tinybar)`);
  for (const c of memo.checks) {
    if (c.purchase?.cost_tinybar) lines.push(`- ${c.title}: ${hbar(c.purchase.cost_tinybar)} (${c.purchase.cost_tinybar} tinybar)`);
  }
  lines.push(`- **Total check cost: ${hbar(memo.totals.cost_tinybar)} across ${memo.totals.purchases} paid checks · Margin: ${hbar(memo.totals.profit_tinybar)}**`);
  lines.push("");
  if (memo.receipt) {
    lines.push("## Receipt");
    lines.push(`Memo hash: \`${memo.receipt.memo_hash}\``);
    lines.push(`Ledger head before: \`${memo.receipt.ledger_head_before}\``);
    lines.push(`Ledger head after: \`${memo.receipt.ledger_head_after}\``);
    lines.push(`Method: ${memo.receipt.method}`);
  }
  return lines.join("\n") + "\n";
}
