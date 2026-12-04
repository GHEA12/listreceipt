import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config } from "../src/config.js";
import { Ledger, verifyLedgerRows } from "../src/ledger.js";
import { MockRail, SpendCapError } from "../src/x402.js";
import { MockProviders, PROVIDERS } from "../src/providers.js";
import { VerificationDesk, verifyReceipt } from "../src/desk.js";

const cleanApp = {
  project: "Example Token",
  token: { address: "0x1f9840a85d5aF5bf1D1762F925BDADdC4201F984", chain: "ethereum" },
  entities: ["Example Labs Ltd"],
  treasury: ["0x1f9840a85d5aF5bf1D1762F925BDADdC4201F984"],
  social: "@exampletoken",
  code: "contract Example { uint256 public x; }",
};

function makeDesk(overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), "listreceipt-test-"));
  const cfg = { ...config, ledgerDir: dir, ...overrides };
  const ledger = new Ledger(dir);
  const rail = new MockRail(cfg, ledger);
  const desk = new VerificationDesk({ rail, providers: new MockProviders(), cfg });
  return { desk, rail, ledger, cfg, dir };
}

test("a clean listing passes: LIST, six paid checks, both money legs in the ledger", async () => {
  const { desk, ledger } = makeDesk();
  const memo = await desk.review(cleanApp, { payer: "0.0.777777" });
  assert.equal(memo.recommendation, "LIST");
  assert.equal(memo.risk_score, 100);
  assert.equal(memo.checks.length, 6);
  assert.ok(memo.checks.every((c) => c.status === "pass"), JSON.stringify(memo.checks.map((c) => [c.id, c.status])));
  assert.equal(memo.totals.purchases, 6);
  assert.equal(memo.totals.cost_tinybar, 100000); // 50000 audit + 5 x 10000
  assert.equal(memo.totals.revenue_tinybar, 150000);
  assert.equal(memo.totals.profit_tinybar, 50000);

  const rows = ledger.rows();
  assert.equal(rows.length, 7); // 1 revenue + 6 costs
  assert.equal(rows[0].kind, "revenue");
  assert.equal(rows[0].counterparty, "0.0.777777");
  assert.ok(rows.slice(1).every((r) => r.kind === "cost"));
  const t = ledger.totals();
  assert.equal(t.revenue_tinybar, 150000);
  assert.equal(t.cost_tinybar, 100000);
  assert.equal(t.profit_tinybar, 50000);
});

test("every ledger row is mock-labelled with a HashScan link, in live row shape", async () => {
  const { desk, ledger } = makeDesk();
  await desk.review(cleanApp);
  for (const row of ledger.rows()) {
    assert.equal(row.mode, "mock");
    assert.equal(row.hashscan_mock, true);
    assert.ok(row.hashscan_url.startsWith("https://hashscan.io/testnet/transaction/"), row.hashscan_url);
    assert.equal(row.asset, "0.0.0");
    assert.ok(row.tx_id.includes("@"), row.tx_id);
  }
  const costCounterparties = new Set(ledger.rows().filter((r) => r.kind === "cost").map((r) => r.counterparty));
  for (const p of Object.values(PROVIDERS)) assert.ok(costCounterparties.has(p.account), p.account);
});

test("a sanctions match forces REJECT", async () => {
  const { desk } = makeDesk();
  const memo = await desk.review({ ...cleanApp, entities: ["Lazarus Group"] });
  assert.equal(memo.recommendation, "REJECT");
  const sanctions = memo.checks.find((c) => c.id === "sanctions");
  assert.equal(sanctions.status, "fail");
  assert.ok(memo.risk_score <= 60);
});

test("an invalid application is rejected before any money moves", async () => {
  const { desk, ledger } = makeDesk();
  await assert.rejects(() => desk.review({ project: "Nope" }), /Invalid listing application/);
  assert.equal(ledger.rows().length, 0);
});

test("the per-check cap refuses a purchase above the limit, before paying", async () => {
  const { rail, ledger } = makeDesk({ maxPerCheckTinybar: 40000 });
  await assert.rejects(
    () => rail.buyCheck({ checkId: "audit", provider: PROVIDERS.audit, amountTinybar: 50000 }),
    SpendCapError,
  );
  assert.equal(ledger.rows().filter((r) => r.kind === "cost").length, 0);
});

test("the per-day cap holds across purchases", async () => {
  const { rail, ledger } = makeDesk({ maxPerDayTinybar: 120000 });
  await rail.buyCheck({ checkId: "audit", provider: PROVIDERS.audit, amountTinybar: 50000 });
  await rail.buyCheck({ checkId: "audit", provider: PROVIDERS.audit, amountTinybar: 50000 });
  await assert.rejects(
    () => rail.buyCheck({ checkId: "audit", provider: PROVIDERS.audit, amountTinybar: 50000 }),
    SpendCapError,
  );
  assert.equal(ledger.spentTodayTinybar(), 100000);
});

test("the receipt chain verifies across two reviews, and tampering breaks it", async () => {
  const { desk, ledger, dir } = makeDesk();
  const memo1 = await desk.review(cleanApp);
  const memo2 = await desk.review({ ...cleanApp, project: "Second Token" });

  assert.equal(ledger.verify().ok, true);
  assert.equal(verifyReceipt(memo1, ledger), true);
  assert.equal(verifyReceipt(memo2, ledger), true);
  // The second receipt chains onto the first run's ledger head.
  assert.equal(memo2.receipt.ledger_head_before, memo1.receipt.ledger_head_after);
  assert.notEqual(memo1.receipt.memo_hash, memo2.receipt.memo_hash);

  // Tamper: rewrite the ledger file with one amount changed.
  const lines = readFileSync(join(dir, "ledger.jsonl"), "utf8").trim().split("\n");
  const row = JSON.parse(lines[2]);
  row.amount_tinybar = 1;
  lines[2] = JSON.stringify(row);
  const tamperedDir = mkdtempSync(join(tmpdir(), "listreceipt-tampered-"));
  writeFileSync(join(tamperedDir, "ledger.jsonl"), lines.join("\n") + "\n");
  const tampered = new Ledger(tamperedDir);
  const verdict = verifyLedgerRows(tampered.rows());
  assert.equal(verdict.ok, false);
  assert.equal(verifyReceipt(memo1, tampered), false);
});
