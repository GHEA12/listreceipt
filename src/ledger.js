// The ListReceipt revenue/cost ledger: an append-only JSONL file where
// every payment the agent receives (work) and pays (inputs) is recorded
// with counterparty, amount, transaction id and a HashScan link.
//
// Rows are hash-chained: each row carries the SHA-256 hash of the previous
// row, and its own hash over its canonical form. Any later edit to a row
// breaks the chain and is caught by verify(). This is the public proof the
// Most Profitable Agent prize asks for: earn and spend, viewable and
// tamper-evident, with HashScan links per transaction.

import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export function sha256Hex(text) {
  return createHash("sha256").update(text).digest("hex");
}

// Deterministic JSON: object keys sorted at every depth, so a row's hash
// does not depend on key insertion order.
export function stableStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(stableStringify).join(",") + "]";
  return "{" + Object.keys(value).sort().map((k) => JSON.stringify(k) + ":" + stableStringify(value[k])).join(",") + "}";
}

export function hashscanTxUrl(txId, network = "testnet") {
  return `https://hashscan.io/${network}/transaction/${txId}`;
}

export const GENESIS_HASH = "GENESIS";

export class Ledger {
  constructor(dir) {
    this.dir = dir;
    mkdirSync(dir, { recursive: true });
    this.path = join(dir, "ledger.jsonl");
  }

  rows() {
    if (!existsSync(this.path)) return [];
    const out = [];
    for (const line of readFileSync(this.path, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try { out.push(JSON.parse(line)); } catch { /* ignore partial lines */ }
    }
    return out;
  }

  headHash() {
    const rows = this.rows();
    return rows.length ? rows[rows.length - 1].hash : GENESIS_HASH;
  }

  /**
   * Append one payment row. Fields: kind ("revenue" | "cost"), direction
   * ("in" | "out"), counterparty, amount_tinybar, purpose, tx_id,
   * hashscan_url, mode ("mock" | "live"). The row is returned with its
   * seq, prev_hash and hash filled in.
   */
  append(fields) {
    const rows = this.rows();
    const row = {
      seq: rows.length + 1,
      ts: new Date().toISOString(),
      asset: "0.0.0",
      ...fields,
      prev_hash: rows.length ? rows[rows.length - 1].hash : GENESIS_HASH,
    };
    row.hash = sha256Hex(stableStringify(row));
    appendFileSync(this.path, JSON.stringify(row) + "\n");
    return row;
  }

  /**
   * What the desk has spent BUYING CHECKS today (UTC calendar day).
   *
   * Only check purchases count: both rails record them with a
   * "check:<id> via <provider>" purpose, and they are the only spend
   * the daily cap exists to bound: enforceCaps() runs inside
   * buyCheck(), before a check is paid for. Other cost rows (a swap
   * purchase, say) are real spend and stay fully counted in totals(),
   * but they are a different kind of spend and must not consume the
   * check budget: a 1 HBAR swap on the same UTC day otherwise errors
   * every check in every fresh memo until midnight.
   */
  checkSpentTodayTinybar() {
    const today = new Date().toISOString().slice(0, 10);
    return this.rows()
      .filter((r) => r.kind === "cost" && String(r.ts).startsWith(today) && String(r.purpose || "").startsWith("check:"))
      .reduce((s, r) => s + Number(r.amount_tinybar || 0), 0);
  }

  totals() {
    const rows = this.rows();
    const sum = (kind) => rows.filter((r) => r.kind === kind).reduce((s, r) => s + Number(r.amount_tinybar || 0), 0);
    const revenue = sum("revenue");
    const cost = sum("cost");
    return { rows: rows.length, revenue_tinybar: revenue, cost_tinybar: cost, profit_tinybar: revenue - cost };
  }

  verify() {
    return verifyLedgerRows(this.rows());
  }
}

// Pure chain check, shared by the CLI and the tests.
export function verifyLedgerRows(rows) {
  let prev = GENESIS_HASH;
  for (const [i, row] of rows.entries()) {
    if (row.seq !== i + 1) return { ok: false, rows: rows.length, brokenAt: row.seq, reason: "sequence gap" };
    if (row.prev_hash !== prev) return { ok: false, rows: rows.length, brokenAt: row.seq, reason: "prev_hash mismatch" };
    const { hash, ...rest } = row;
    if (sha256Hex(stableStringify(rest)) !== hash) return { ok: false, rows: rows.length, brokenAt: row.seq, reason: "hash mismatch (row edited)" };
    prev = hash;
  }
  return { ok: true, rows: rows.length };
}
