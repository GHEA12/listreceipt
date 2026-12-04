import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config } from "../src/config.js";
import { Ledger } from "../src/ledger.js";
import { createDemoServer } from "../src/server.js";
import { verifyReceipt } from "../src/desk.js";

// Every test gets its own server on an ephemeral port with its own temp
// ledger dir, in mock mode: no network, no real ledger, no account.
async function startServer(t) {
  const dir = mkdtempSync(join(tmpdir(), "listreceipt-server-"));
  const cfg = { ...config, mode: "mock", ledgerDir: dir };
  const server = createDemoServer({ cfg });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  return { cfg, dir, ledger: new Ledger(dir), base: `http://127.0.0.1:${server.address().port}` };
}

const mockPaymentHeader = (payer = "0.0.777777") =>
  Buffer.from(JSON.stringify({ x402Version: 2, payer, payload: { mock: true } }), "utf8").toString("base64");

test("the report endpoint answers 402 with a PAYMENT-REQUIRED header priced at the report fee", async (t) => {
  const { cfg, ledger, base } = await startServer(t);
  const res = await fetch(`${base}/report/application`);
  assert.equal(res.status, 402);
  const header = res.headers.get("PAYMENT-REQUIRED");
  assert.ok(header, "PAYMENT-REQUIRED header present");
  const paymentRequired = JSON.parse(Buffer.from(header, "base64").toString("utf8"));
  assert.equal(paymentRequired.x402Version, 2);
  assert.equal(paymentRequired.accepts.length, 1);
  const accepts = paymentRequired.accepts[0];
  assert.equal(accepts.scheme, "exact");
  assert.equal(accepts.network, "hedera:testnet");
  assert.equal(accepts.asset, "0.0.0");
  assert.equal(accepts.amount, String(cfg.reportFeeTinybar));
  assert.equal(accepts.payTo, cfg.agentAccount);
  // The body carries the same PaymentRequired JSON for humans.
  const body = await res.json();
  assert.equal(body.accepts[0].amount, String(cfg.reportFeeTinybar));
  // An unpaid request moves no money.
  assert.equal(ledger.rows().length, 0);
});

test("a paid report (mock) appends the revenue row, returns the memo, and the totals add up", async (t) => {
  const { cfg, ledger, base } = await startServer(t);
  const res = await fetch(`${base}/report/application`, {
    headers: { "PAYMENT-SIGNATURE": mockPaymentHeader("0.0.777777") },
  });
  assert.equal(res.status, 200);
  const memo = await res.json();
  assert.equal(memo.recommendation, "LIST");
  assert.equal(memo.totals.revenue_tinybar, cfg.reportFeeTinybar);
  assert.equal(memo.totals.cost_tinybar, 100000); // 50000 audit + 5 x 10000
  assert.equal(memo.totals.profit_tinybar, cfg.reportFeeTinybar - 100000);
  // The endpoint recorded the fee; the desk's receipt points at that row.
  assert.equal(memo.receipt.fee_ledger_seq, 1);

  const rows = ledger.rows();
  assert.equal(rows.length, 7); // 1 revenue + 6 costs, fee counted once
  const fee = rows[0];
  assert.equal(fee.kind, "revenue");
  assert.equal(fee.direction, "in");
  assert.equal(fee.counterparty, "0.0.777777");
  assert.equal(fee.amount_tinybar, cfg.reportFeeTinybar);
  assert.equal(fee.mode, "mock");
  assert.equal(fee.hashscan_mock, true);
  assert.ok(rows.slice(1).every((r) => r.kind === "cost" && r.direction === "out"));

  const totals = ledger.totals();
  assert.equal(totals.revenue_tinybar, cfg.reportFeeTinybar);
  assert.equal(totals.cost_tinybar, 100000);
  assert.equal(totals.profit_tinybar, cfg.reportFeeTinybar - 100000);
  assert.equal(ledger.verify().ok, true);
  assert.equal(verifyReceipt(memo, ledger), true);
});

test("the demo page renders the ledger, its totals and the latest review", async (t) => {
  const { cfg, base } = await startServer(t);
  let res = await fetch(`${base}/`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /text\/html/);
  let page = await res.text();
  assert.match(page, /ListReceipt/);
  assert.match(page, /Chain verification:/);
  assert.match(page, /No reviews yet/);
  assert.match(page, /No payments recorded yet/);

  const paid = await fetch(`${base}/report/application`, {
    headers: { "PAYMENT-SIGNATURE": mockPaymentHeader() },
  });
  assert.equal(paid.status, 200);
  await paid.json();

  res = await fetch(`${base}/`);
  page = await res.text();
  assert.match(page, /Uniswap \(UNI\)/); // latest review summary + revenue row purpose
  assert.match(page, /LIST/);
  assert.match(page, new RegExp(`revenue <strong>${cfg.reportFeeTinybar.toLocaleString("en-US")} tinybar</strong>`));
  assert.match(page, /Verification report fee/);
  assert.match(page, /hashscan\.io\/testnet\/transaction\//);
});

test("an unknown report id 404s, with or without payment, and moves no money", async (t) => {
  const { ledger, base } = await startServer(t);
  let res = await fetch(`${base}/report/nope`);
  assert.equal(res.status, 404);
  res = await fetch(`${base}/report/nope`, { headers: { "PAYMENT-SIGNATURE": mockPaymentHeader() } });
  assert.equal(res.status, 404);
  const body = await res.json();
  assert.ok(body.available.includes("application"));
  assert.ok(body.available.includes("application-sanctions"));
  assert.equal(ledger.rows().length, 0);
});

test("the sanctions example flows through the paid endpoint to a REJECT memo", async (t) => {
  const { ledger, base } = await startServer(t);
  const res = await fetch(`${base}/report/application-sanctions`, {
    headers: { "PAYMENT-SIGNATURE": mockPaymentHeader() },
  });
  assert.equal(res.status, 200);
  const memo = await res.json();
  assert.equal(memo.recommendation, "REJECT");
  assert.equal(ledger.totals().revenue_tinybar, memo.totals.revenue_tinybar);
  assert.equal(ledger.verify().ok, true);
});
