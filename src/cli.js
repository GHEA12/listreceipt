#!/usr/bin/env node
// ListReceipt CLI: review | ledger
//
//   node src/cli.js review <application.json> [--payer 0.0.x]
//   node src/cli.js ledger

import { readFileSync } from "node:fs";
import { config } from "./config.js";
import { Ledger } from "./ledger.js";
import { createRail } from "./x402.js";
import { MockProviders } from "./providers.js";
import { VerificationDesk, renderMemoMarkdown, verifyReceipt } from "./desk.js";

const [cmd, ...args] = process.argv.slice(2);
const argVal = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

async function main() {
  if (cmd === "review") {
    const file = args.find((a) => !a.startsWith("--") && a !== argVal("--payer"));
    if (!file) throw new Error("Usage: node src/cli.js review <application.json> [--payer 0.0.x]");
    const app = JSON.parse(readFileSync(file, "utf8"));
    const rail = createRail(config);
    const desk = new VerificationDesk({ rail, providers: new MockProviders(), cfg: config });
    const memo = await desk.review(app, { payer: argVal("--payer") || "0.0.888888" });
    const saved = desk.saveMemo(memo);
    process.stdout.write(renderMemoMarkdown(memo));
    console.log(`Memo saved: ${saved}`);
    console.log(`Receipt verifies against the ledger: ${verifyReceipt(memo, rail.ledger)}`);
    return;
  }

  if (cmd === "ledger") {
    const ledger = new Ledger(config.ledgerDir);
    const rows = ledger.rows();
    for (const r of rows) {
      const sign = r.direction === "in" ? "+" : "-";
      console.log(`#${r.seq} [${r.mode}] ${sign}${r.amount_tinybar} tinybar · ${r.kind} · ${r.counterparty} · ${r.purpose}`);
      console.log(`     tx ${r.tx_id} · ${r.hashscan_url}${r.hashscan_mock ? " (mock)" : ""}`);
    }
    const t = ledger.totals();
    console.log(`Totals: revenue ${t.revenue_tinybar} · cost ${t.cost_tinybar} · profit ${t.profit_tinybar} tinybar across ${t.rows} rows`);
    const v = ledger.verify();
    console.log(`Chain verification: ${v.ok ? "OK" : `BROKEN at row ${v.brokenAt} (${v.reason})`} (${v.rows} rows)`);
    return;
  }

  console.log("Usage: node src/cli.js review <application.json> [--payer 0.0.x] | node src/cli.js ledger");
}

main().catch((err) => {
  console.error(String(err.message || err));
  process.exit(1);
});
