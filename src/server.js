// The ListReceipt demo server: the desk's public face, and its revenue leg.
//
//   GET /             : the demo page: what ListReceipt is, the desk's
//                       latest review, and the live ledger rendered as a
//                       table with totals and the hash-chain status.
//   GET /report/:id   : the paid verification report for one of the
//                       examples/ applications (the id is the example's
//                       file stem: "application", "application-sanctions"),
//                       protected by x402 exactly the way the desk pays
//                       its providers:
//                         no payment  -> 402 + PAYMENT-REQUIRED header
//                         with payment -> verify + settle through the
//                           configured facilitator, append the REVENUE
//                           row, run the review, return the memo JSON.
//                       The endpoint is idempotent (src/idempotency.js):
//                       the 402 advertises Idempotency-Key support, a
//                       retry with the same key, or a replay of the same
//                       signed payment, returns the original memo with
//                       no second settlement and no second ledger row.
//
// The payment dance mirrors the proven stub provider
// (scripts/x402-stub-server.mjs): PaymentRequired travels in the base64
// PAYMENT-REQUIRED header (body too, for humans), the facilitator calls
// are the stub's own callFacilitator, and a successful settle is echoed
// in a PAYMENT-RESPONSE header.
//
// Modes: in live mode the payment is real: verify/settle run against
// the configured facilitator and the revenue row carries the settled
// transaction id. Receive mode (LISTRECEIPT_MODE=receive) is the same
// real revenue leg with the spend side disabled: it is the public
// demo's mode, because receiving needs no agent private key on the
// host (settlement is the buyer's signed payload, submitted by the
// facilitator). In mock mode the 402 is still issued, and any
// PAYMENT-SIGNATURE header is accepted as a simulated payment that
// settles instantly through the mock rail, so the whole flow is
// demoable with curl and no network. Either way the fee is recorded
// once, by this endpoint, and handed to the desk as its fee row; the
// desk's check purchases keep flowing through the rail and its caps.

import { createServer } from "node:http";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { config, ROOT } from "./config.js";
import { validateApplication } from "./checks.js";
import { MockProviders } from "./providers.js";
import { VerificationDesk } from "./desk.js";
import { createRail } from "./x402.js";
import { IdempotencyStore, extractPaymentTxId } from "./idempotency.js";
import { callFacilitator } from "../scripts/x402-stub-server.mjs";

const ts = () => new Date().toISOString();
const stage = (msg) => console.log(`[server ${ts()}] stage: ${msg}`);
const hbar = (tinybar) => `${(Number(tinybar) / 1e8).toFixed(8).replace(/\.?0+$/, "") || "0"} HBAR`;
const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** The demo's catalogue: every examples/*.json application, by file stem. */
export function loadApplications(dir = join(ROOT, "examples")) {
  const apps = new Map();
  if (!existsSync(dir)) return apps;
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".json")).sort()) {
    try {
      apps.set(basename(file, ".json"), JSON.parse(readFileSync(join(dir, file), "utf8")));
    } catch { /* a broken example is not in the catalogue */ }
  }
  return apps;
}

/** The newest memo the desk saved next to the ledger, if any. */
function latestMemo(ledgerDir) {
  const dir = join(ledgerDir, "memos");
  if (!existsSync(dir)) return null;
  const files = readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
  if (!files.length) return null;
  try {
    return JSON.parse(readFileSync(join(dir, files[files.length - 1]), "utf8"));
  } catch {
    return null;
  }
}

function renderDemoPage({ cfg, ledger, applications }) {
  const rows = ledger.rows();
  const totals = ledger.totals();
  const verdict = ledger.verify();
  const memo = latestMemo(ledger.dir);

  const rowHtml = rows.map((r) => {
    const sign = r.direction === "in" ? "+" : "−";
    const link = r.hashscan_url
      ? `<a class="txid" href="${esc(r.hashscan_url)}" title="${esc(r.tx_id)}">${esc(r.tx_id)}</a>${r.hashscan_mock ? " (mock)" : ""}`
      : `<span class="txid" title="${esc(r.tx_id)}">${esc(r.tx_id)}</span>`;
    return `<tr>
      <td class="seq">${r.seq}</td>
      <td class="time">${esc(String(r.ts).replace("T", " ").replace(/\..*$/, " UTC"))}</td>
      <td><span class="dir ${r.direction === "in" ? "dir-in" : "dir-out"}">${r.direction === "in" ? "in · revenue" : "out · cost"}</span></td>
      <td class="purpose">${esc(r.purpose)}</td>
      <td class="cp"><code>${esc(r.counterparty)}</code></td>
      <td class="num">${sign}${Number(r.amount_tinybar).toLocaleString("en-US")} tinybar<br><span class="muted">${sign}${hbar(r.amount_tinybar)}</span></td>
      <td class="tx">${link}</td>
    </tr>`;
  }).join("\n");

  const memoHtml = memo ? `
    <p class="memo-project">${esc(memo.application.project)}</p>
    <p class="memo-line">Recommendation: <strong class="rec ${memo.recommendation === "LIST" ? "rec-good" : memo.recommendation === "REJECT" ? "rec-bad" : "rec-mid"}">${esc(memo.recommendation)}</strong> · Risk score: ${memo.risk_score}/100 · Generated: ${esc(memo.generated_at)}</p>
    <p class="memo-line">Fee ${Number(memo.totals.revenue_tinybar).toLocaleString("en-US")} tinybar · Checks ${Number(memo.totals.cost_tinybar).toLocaleString("en-US")} tinybar · Margin ${Number(memo.totals.profit_tinybar).toLocaleString("en-US")} tinybar</p>
    <p class="muted memo-hash">Memo hash <code>${esc(String(memo.receipt?.memo_hash || "").slice(0, 16))}…</code> · Fee ledger row #${memo.receipt?.fee_ledger_seq}</p>`
    : `<p class="muted">No reviews yet. Buy a report below and the first memo lands here.</p>`;

  const reportsHtml = [...applications.entries()].map(([id, app]) => `
    <article class="report">
      <code class="endpoint">GET /report/${esc(id)}</code>
      <h3 class="report-project">${esc(app.project)}</h3>
      <p class="muted report-price">Price: ${cfg.reportFeeTinybar.toLocaleString("en-US")} tinybar (${hbar(cfg.reportFeeTinybar)}) in HBAR, payTo <code>${esc(cfg.agentAccount)}</code></p>
      <button type="button" onclick="buyReport('${esc(id)}', 'out-${esc(id)}')">Buy this report (${cfg.mode === "mock" ? "mock payment" : "x402"})</button>
      <pre id="out-${esc(id)}" class="result"></pre>
    </article>`).join("\n");

  const modeLabel = cfg.mode === "receive" ? "live (receive-only)" : cfg.mode;
  const paymentNote = cfg.mode === "mock"
    ? `In mock mode, any <code>PAYMENT-SIGNATURE</code> header settles instantly through the mock rail.
  Live mode is stricter. It needs a real x402 client (e.g. <code>@x402/fetch</code>).
  A mock payload is rejected by the facilitator there. That rejection is the correct answer.`
    : `This deployment takes real Hedera testnet payments.
  Bring a real x402 client (e.g. <code>@x402/fetch</code>).
  The button above sends a simulated payload. The facilitator rejects it.
  That rejection is the correct answer.
  The desk's spend side is disabled here.
  So the six checks settle in-process, and their ledger rows stay labelled mock.`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>ListReceipt: verification desk on Hedera x402</title>
<style>
  :root {
    color-scheme: dark;
    --bg: #07070d;
    --panel: #10101a;
    --panel-2: #151524;
    --line: rgba(163, 155, 219, .18);
    --line-soft: rgba(163, 155, 219, .09);
    --text: #edeaf8;
    --muted: #9c98b4;
    --accent: #a78fff;
    --accent-2: #6f7cff;
    --violet: #8259ef;
    --green: #3ecf82;
    --red: #ff6473;
    --amber: #ffb454;
    --mono: ui-monospace, "SF Mono", "Cascadia Code", Menlo, Consolas, monospace;
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; }
  body {
    font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
    background: var(--bg);
    background-image:
      radial-gradient(62rem 30rem at 75% -12%, rgba(130, 89, 239, .17), transparent 60%),
      radial-gradient(48rem 26rem at -5% 0%, rgba(84, 101, 255, .10), transparent 55%);
    background-attachment: fixed;
    color: var(--text);
    line-height: 1.55;
    -webkit-font-smoothing: antialiased;
  }
  .wrap { max-width: 68rem; margin: 0 auto; padding: 1.3rem 1.25rem 3rem; }
  a { color: var(--accent); text-decoration: none; }
  a:hover { text-decoration: underline; }
  code { font-family: var(--mono); font-size: .88em; color: #d3ccf7; overflow-wrap: anywhere; }
  .muted { color: var(--muted); font-size: .86em; }

  /* Brand bar */
  .topbar { display: flex; align-items: center; justify-content: space-between; gap: 1rem; flex-wrap: wrap; padding: .3rem 0 1.15rem; border-bottom: 1px solid var(--line-soft); }
  .brand { display: flex; align-items: center; gap: .6rem; }
  .mark { display: inline-flex; align-items: center; justify-content: center; width: 2rem; height: 2rem; border-radius: .55rem; background: linear-gradient(135deg, var(--violet), var(--accent-2)); color: #fff; font-size: 1.3rem; font-weight: 700; line-height: 1; box-shadow: 0 4px 18px rgba(130, 89, 239, .45); flex: none; }
  .mark-sm { width: 1.35rem; height: 1.35rem; font-size: .85rem; border-radius: .38rem; }
  .wordmark { font-size: 1.12rem; font-weight: 700; letter-spacing: -.01em; }
  .top-pills { display: flex; gap: .5rem; flex-wrap: wrap; }
  .pill { display: inline-flex; align-items: center; gap: .45rem; padding: .3rem .72rem; border: 1px solid var(--line); border-radius: 999px; font-size: .78rem; color: var(--muted); background: rgba(255, 255, 255, .02); }
  .pill .dot { width: .5rem; height: .5rem; border-radius: 50%; background: var(--green); box-shadow: 0 0 9px var(--green); flex: none; }
  .pill-mode { color: var(--text); border-color: rgba(62, 207, 130, .35); }

  /* Hero */
  .hero { padding: 2.7rem 0 0; }
  .eyebrow { text-transform: uppercase; letter-spacing: .24em; font-size: .7rem; font-weight: 600; color: var(--accent); margin: 0 0 .85rem; }
  .hero h1 { font-size: clamp(2.7rem, 7.5vw, 4.3rem); line-height: 1.02; letter-spacing: -.03em; font-weight: 800; margin: 0 0 1.05rem; background: linear-gradient(92deg, #ffffff 15%, #bdaeff 55%, #7d8cff 95%); -webkit-background-clip: text; background-clip: text; -webkit-text-fill-color: transparent; color: transparent; }
  .lede { font-size: 1.22rem; line-height: 1.45; margin: 0 0 .7rem; max-width: 45rem; }
  .lede strong { font-weight: 650; }
  .intro { color: var(--muted); max-width: 47rem; margin: 0; }
  .specs { display: grid; grid-template-columns: repeat(auto-fit, minmax(11rem, 1fr)); gap: 1px; background: var(--line-soft); border: 1px solid var(--line-soft); border-radius: .9rem; overflow: hidden; margin: 1.9rem 0 0; padding: 0; }
  .spec { background: var(--panel); padding: .85rem 1rem; display: flex; flex-direction: column; justify-content: flex-start; }
  .spec dt { font-size: .66rem; text-transform: uppercase; letter-spacing: .15em; color: var(--muted); margin: 0 0 .35rem; }
  .spec dd { margin: 0; font-size: .88rem; line-height: 1.4; }
  .spec-detail { display: block; color: var(--muted); font-size: .84rem; margin-top: .1rem; overflow-wrap: anywhere; }

  /* Stat band */
  .stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(10.5rem, 1fr)); gap: .8rem; margin: 1.25rem 0 0; }
  .stat { background: linear-gradient(180deg, var(--panel-2), var(--panel)); border: 1px solid var(--line-soft); border-radius: 1rem; padding: 1rem 1.1rem; display: flex; flex-direction: column; gap: .28rem; }
  .stat-label { font-size: .66rem; text-transform: uppercase; letter-spacing: .17em; color: var(--muted); }
  .stat-value { font-size: 1.42rem; font-weight: 700; letter-spacing: -.01em; font-variant-numeric: tabular-nums; }
  .stat-sub { font-size: .8rem; color: var(--muted); font-variant-numeric: tabular-nums; }
  .stat-neg .stat-value { color: var(--red); }

  /* Cards */
  .card { background: linear-gradient(180deg, rgba(255, 255, 255, .025), rgba(255, 255, 255, 0) 45%), var(--panel); border: 1px solid var(--line-soft); border-radius: 1.1rem; padding: 1.45rem 1.5rem; margin: 1.25rem 0 0; }
  .card-slim { padding-top: 1rem; padding-bottom: 1.05rem; }
  .card-slim .card-head { margin-bottom: .3rem; }
  .card-slim p { margin: 0; }
  .card-head { display: flex; align-items: center; justify-content: space-between; gap: 1rem; flex-wrap: wrap; margin-bottom: .85rem; }
  .card h2 { font-size: 1.05rem; margin: 0; display: flex; align-items: center; gap: .6rem; }
  .card h2::before { content: ""; width: .5rem; height: 1.05rem; border-radius: 2px; background: linear-gradient(180deg, var(--violet), var(--accent-2)); flex: none; }
  .card p { margin: .55rem 0; }
  .chain-pill, .price-pill { display: inline-flex; align-items: center; padding: .26rem .7rem; border-radius: 999px; font-size: .76rem; font-weight: 600; border: 1px solid var(--line); color: var(--muted); white-space: nowrap; }
  .chain-pill.ok { background: rgba(62, 207, 130, .12); border-color: rgba(62, 207, 130, .35); color: var(--green); }
  .chain-pill.broken { background: rgba(255, 100, 115, .12); border-color: rgba(255, 100, 115, .35); color: var(--red); }
  .price-pill { background: rgba(130, 89, 239, .12); border-color: rgba(130, 89, 239, .35); color: #c9bcff; font-variant-numeric: tabular-nums; }
  .ok { color: var(--green); font-weight: 600; }
  .broken { color: var(--red); font-weight: 600; }
  .chain-line { color: var(--muted); font-size: .93rem; }
  .totals-line { font-variant-numeric: tabular-nums; background: rgba(130, 89, 239, .07); border: 1px solid var(--line-soft); border-radius: .7rem; padding: .65rem .95rem; font-size: .93rem; }

  /* Latest review */
  .memo-project { font-size: 1.28rem; font-weight: 700; letter-spacing: -.01em; margin: .15rem 0 .55rem; }
  .memo-line { color: var(--muted); }
  .memo-line strong { color: var(--text); }
  .rec { padding: .12rem .55rem; border-radius: 999px; font-size: .85em; }
  .memo-line strong.rec-good { background: rgba(62, 207, 130, .14); color: var(--green); }
  .memo-line strong.rec-bad { background: rgba(255, 100, 115, .13); color: var(--red); }
  .memo-line strong.rec-mid { background: rgba(255, 180, 84, .13); color: var(--amber); }
  .memo-hash { font-size: .8rem; }

  /* Ledger table */
  .table-wrap { overflow-x: auto; margin-top: 1rem; border: 1px solid var(--line-soft); border-radius: .8rem; }
  table { border-collapse: collapse; width: 100%; font-size: .88rem; min-width: 46rem; }
  thead th { text-align: left; font-size: .66rem; text-transform: uppercase; letter-spacing: .13em; color: var(--muted); font-weight: 600; padding: .7rem .8rem; background: rgba(255, 255, 255, .02); border-bottom: 1px solid var(--line); white-space: nowrap; }
  tbody td { padding: .55rem .8rem; border-bottom: 1px solid var(--line-soft); vertical-align: top; }
  tbody tr:last-child td { border-bottom: none; }
  tbody tr:hover { background: rgba(130, 89, 239, .045); }
  th.num, td.num { text-align: right; white-space: nowrap; }
  td.num { font-variant-numeric: tabular-nums; }
  td.seq { color: var(--muted); font-family: var(--mono); font-size: .82rem; }
  td.time { white-space: nowrap; color: var(--muted); font-size: .84rem; }
  td.cp code { font-size: .8rem; }
  td.tx { font-family: var(--mono); font-size: .78rem; color: var(--muted); white-space: nowrap; }
  .txid { display: inline-block; max-width: 12.5rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; vertical-align: bottom; }
  .dir { display: inline-block; padding: .13rem .55rem; border-radius: 999px; font-size: .74rem; font-weight: 600; white-space: nowrap; }
  .dir-in { background: rgba(62, 207, 130, .13); color: var(--green); }
  .dir-out { background: rgba(157, 143, 255, .13); color: var(--accent); }

  /* Report catalogue */
  .reports { display: grid; grid-template-columns: repeat(auto-fit, minmax(17rem, 1fr)); gap: .9rem; margin-top: 1.05rem; align-items: stretch; }
  .report { border: 1px solid var(--line-soft); border-radius: .95rem; padding: 1.1rem 1.15rem; background: var(--panel-2); display: flex; flex-direction: column; gap: .55rem; height: 100%; }
  .endpoint { align-self: flex-start; background: rgba(130, 89, 239, .12); border: 1px solid rgba(130, 89, 239, .32); color: #c9bcff; padding: .24rem .6rem; border-radius: .5rem; font-size: .78rem; }
  .report-project { margin: 0; font-size: 1.02rem; line-height: 1.35; }
  .report-price { margin: 0; }
  button { margin-top: auto; appearance: none; border: none; cursor: pointer; background: linear-gradient(135deg, var(--violet), var(--accent-2)); color: #fff; font: inherit; font-weight: 600; font-size: .9rem; padding: .62rem 1rem; border-radius: .65rem; box-shadow: 0 6px 20px rgba(130, 89, 239, .32); transition: box-shadow .15s ease, transform .08s ease; }
  button:hover { box-shadow: 0 8px 26px rgba(130, 89, 239, .5); }
  button:active { transform: translateY(1px); }
  button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  pre.result { white-space: pre-wrap; word-break: break-word; max-height: 20rem; overflow: auto; font-size: .76rem; background: #0a0a13; border: 1px solid var(--line-soft); border-radius: .6rem; padding: .7rem .8rem; margin: 0; color: #bdb8d9; }
  pre.result:empty { display: none; }
  .fineprint { margin-top: 1.15rem; line-height: 1.65; }

  .foot { display: flex; align-items: center; gap: .55rem; color: var(--muted); font-size: .82rem; padding: 1.25rem 0 0; }

  @media (max-width: 40rem) {
    .wrap { padding: 1rem .9rem 2.2rem; }
    .hero { padding-top: 1.7rem; }
    .card { padding: 1.1rem 1rem; }
    .stats { grid-template-columns: 1fr 1fr; }
    .lede { font-size: 1.08rem; }
  }
</style>
</head>
<body>
<div class="wrap">
<header class="topbar">
  <div class="brand"><span class="mark">ħ</span><span class="wordmark">ListReceipt</span></div>
  <div class="top-pills">
    <span class="pill pill-mode"><span class="dot"></span>${esc(modeLabel)}</span>
    <span class="pill">${esc(cfg.network)}</span>
  </div>
</header>

<section class="hero">
  <p class="eyebrow">Hedera · x402 · Verification desk</p>
  <h1>ListReceipt</h1>
  <p class="lede"><strong>A verification desk for freelancer listings and invoices, on Hedera x402.</strong></p>
  <p class="intro">A client pays the desk a fee. The fee buys a listing risk report.</p>
  <p class="intro">The desk buys six checks as x402-paid inputs: audit, holders, treasury, sanctions, social, code.</p>
  <p class="intro">Deterministic rules score every answer.</p>
  <p class="intro">The receipt lands on a public, hash-chained ledger of revenue and cost.</p>
  <p class="intro">Every payment in and out carries a HashScan link.</p>
  <dl class="specs">
    <div class="spec"><dt>Mode</dt><dd><strong>${esc(modeLabel)}</strong></dd></div>
    <div class="spec"><dt>Network</dt><dd>${esc(cfg.network)} <span class="spec-detail">(HBAR, asset 0.0.0)</span></dd></div>
    <div class="spec"><dt>Agent account</dt><dd><code>${esc(cfg.agentAccount)}</code></dd></div>
    <div class="spec"><dt>Facilitator</dt><dd>${esc(cfg.facilitatorName)} <span class="spec-detail">(${esc(cfg.facilitator.url)})</span></dd></div>
  </dl>
</section>

<section class="stats" aria-label="Desk totals">
  <div class="stat"><span class="stat-label">Revenue</span><span class="stat-value">${hbar(totals.revenue_tinybar)}</span><span class="stat-sub">${totals.revenue_tinybar.toLocaleString("en-US")} tinybar in</span></div>
  <div class="stat"><span class="stat-label">Cost</span><span class="stat-value">${hbar(totals.cost_tinybar)}</span><span class="stat-sub">${totals.cost_tinybar.toLocaleString("en-US")} tinybar out</span></div>
  <div class="stat${totals.profit_tinybar < 0 ? " stat-neg" : ""}"><span class="stat-label">Profit</span><span class="stat-value">${hbar(totals.profit_tinybar)}</span><span class="stat-sub">${totals.profit_tinybar.toLocaleString("en-US")} tinybar margin</span></div>
  <div class="stat"><span class="stat-label">Ledger</span><span class="stat-value">${totals.rows} rows</span><span class="stat-sub">${verdict.ok ? "hash-chain verified" : `chain broken at row ${verdict.brokenAt}`}</span></div>
</section>

<section class="card${memo ? "" : " card-slim"}">
  <div class="card-head"><h2>Latest review</h2></div>
  ${memoHtml}
</section>

<section class="card">
  <div class="card-head"><h2>The ledger</h2>${verdict.ok
    ? `<span class="chain-pill ok">Chain OK</span>`
    : `<span class="chain-pill broken">Chain broken</span>`}</div>
  <p class="chain-line">Chain verification: ${verdict.ok
    ? `<span class="ok">OK</span> (${verdict.rows} rows, every hash links to the previous row)`
    : `<span class="broken">BROKEN at row ${verdict.brokenAt} (${esc(verdict.reason)})</span>`}</p>
  <p class="totals-line">Totals: revenue <strong>${totals.revenue_tinybar.toLocaleString("en-US")} tinybar</strong> (${hbar(totals.revenue_tinybar)}) ·
  cost <strong>${totals.cost_tinybar.toLocaleString("en-US")} tinybar</strong> (${hbar(totals.cost_tinybar)}) ·
  profit <strong>${totals.profit_tinybar.toLocaleString("en-US")} tinybar</strong> (${hbar(totals.profit_tinybar)})</p>
  <div class="table-wrap">
  <table>
    <thead><tr><th>#</th><th>Time</th><th>Direction</th><th>Purpose</th><th>Counterparty</th><th class="num">Amount</th><th>Transaction</th></tr></thead>
    <tbody>
${rowHtml || `<tr><td colspan="7" class="muted">No payments recorded yet.</td></tr>`}
    </tbody>
  </table>
  </div>
</section>

<section class="card">
  <div class="card-head"><h2>Buy a verification report</h2><span class="price-pill">${cfg.reportFeeTinybar.toLocaleString("en-US")} tinybar / report</span></div>
  <p>Each report is an x402-protected endpoint.<br>
  Ask without paying and it answers <code>402</code>, with a <code>PAYMENT-REQUIRED</code> header.<br>
  Pay the fee and it settles. The revenue lands in the ledger above.<br>
  The six checks run. The risk memo comes back as JSON.</p>
  <p>The endpoint is <strong>retry-safe</strong>.<br>
  Send an <code>Idempotency-Key</code> header with your payment.<br>
  A retry with the same key returns the same report. No second charge.<br>
  No second settlement. No second ledger row.<br>
  The 402 advertises this in <code>extensions.idempotency</code>, and in <code>accepts[0].extra.idempotency</code>.</p>
  <div class="reports">
${reportsHtml}
  </div>
  <p class="muted fineprint">With curl, <code>curl -i &lt;this-server&gt;/report/application</code> shows the 402.
  ${paymentNote}
  Reload this page after a purchase. The new ledger rows and the latest review appear here.</p>
</section>

<footer class="foot"><span class="mark mark-sm">ħ</span><span>ListReceipt: every earn and spend, receipted on a public, hash-chained ledger.</span></footer>
</div>

<script>
async function buyReport(id, outId) {
  const out = document.getElementById(outId);
  out.textContent = "Asking for the report (expecting a 402)...";
  try {
    const first = await fetch("/report/" + id);
    if (first.status !== 402) { out.textContent = "Unexpected first answer: HTTP " + first.status; return; }
    const payload = { x402Version: 2, payer: "0.0.888888", payload: { mock: true } };
    const paid = await fetch("/report/" + id, { headers: { "PAYMENT-SIGNATURE": btoa(JSON.stringify(payload)) } });
    const body = await paid.json().catch(() => ({}));
    out.textContent = "HTTP " + paid.status + "\\n" + JSON.stringify(body, null, 2);
  } catch (err) {
    out.textContent = "Failed: " + err.message;
  }
}
</script>
</body>
</html>
`;
}

export function createDemoServer({ cfg = config, rail = null, desk = null, applications = null } = {}) {
  const theRail = rail ?? createRail(cfg);
  const theDesk = desk ?? new VerificationDesk({ rail: theRail, providers: new MockProviders(), cfg });
  const ledger = theRail.ledger;
  const apps = applications ?? loadApplications();
  const idemStore = new IdempotencyStore(ledger.dir);
  // Purchases carrying an Idempotency-Key are serialized per
  // (report, key) while in flight, so a concurrent retry observes the
  // first purchase's record instead of racing it to the facilitator.
  const inFlight = new Map();

  const requirements = {
    scheme: "exact",
    network: cfg.network,
    asset: cfg.asset,
    amount: String(cfg.reportFeeTinybar),
    payTo: cfg.agentAccount,
    maxTimeoutSeconds: 300,
    extra: {
      feePayer: cfg.facilitator.feePayer,
      // Retry-safety, advertised where an x402 client already looks:
      // the requirements' extra (next to feePayer) and the
      // PaymentRequired extensions (see send402). Honoured in the
      // handler below and in src/idempotency.js.
      idempotency: { supported: true, header: "Idempotency-Key" },
    },
  };

  const server = createServer(async (req, res) => {
    const sendJson = (status, obj, headers = {}) => {
      res.writeHead(status, { "Content-Type": "application/json", ...headers });
      res.end(JSON.stringify(obj));
    };
    // Same shape as the stub provider's 402: the PaymentRequired JSON in
    // the base64 PAYMENT-REQUIRED header (what x402 v2 clients read) and
    // in the body (for humans).
    const send402 = (id, app, error) => {
      const paymentRequired = {
        x402Version: 2,
        error,
        resource: {
          url: `http://${req.headers.host}/report/${id}`,
          description: `ListReceipt verification report: ${app.project}`,
          mimeType: "application/json",
        },
        accepts: [requirements],
        extensions: {
          idempotency: {
            supported: true,
            header: "Idempotency-Key",
            scope: "payer + resource + key",
            behaviour: "A retry with the same Idempotency-Key returns the original report without a second settlement or a second ledger row.",
          },
        },
      };
      const header = Buffer.from(JSON.stringify(paymentRequired), "utf8").toString("base64");
      return sendJson(402, paymentRequired, { "PAYMENT-REQUIRED": header });
    };

    try {
      const url = new URL(req.url, "http://localhost");

      if (req.method === "GET" && url.pathname === "/") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        return res.end(renderDemoPage({ cfg, ledger, applications: apps }));
      }

      const reportMatch = url.pathname.match(/^\/report\/([^/]+)$/);
      if (req.method === "GET" && reportMatch) {
        const id = decodeURIComponent(reportMatch[1]);
        const app = apps.get(id);
        if (!app) {
          return sendJson(404, { error: `unknown report id: ${id}`, available: [...apps.keys()] });
        }
        // Validate before any money moves, as everywhere in the desk.
        const problems = validateApplication(app);
        if (problems.length) return sendJson(400, { error: "invalid application", problems });

        const signatureHeader = req.headers["payment-signature"] || req.headers["x-payment"];
        if (!signatureHeader) {
          stage(`GET /report/${id}: no payment signature, answering 402 (${requirements.amount} tinybar to ${requirements.payTo})`);
          return send402(id, app, "Payment required");
        }
        let paymentPayload = null;
        try { paymentPayload = JSON.parse(Buffer.from(signatureHeader, "base64").toString("utf8")); } catch { /* mock mode tolerates any header */ }

        const purpose = `Verification report fee: ${app.project}`;
        const rawKey = req.headers["idempotency-key"];
        const idempotencyKey = typeof rawKey === "string" && rawKey.trim() ? rawKey.trim().slice(0, 255) : null;
        // Signal 2 (src/idempotency.js): the payment's own transaction
        // id, read from the signed transaction in the payload, a
        // byte-identical replay carries the same id and dedupes before
        // any facilitator call, key or no key.
        const paymentTxId = await extractPaymentTxId(paymentPayload);

        // One paid purchase, end to end. Rejections are thrown as
        // { paymentError } and answered with a fresh 402 by the caller;
        // a completed earlier purchase short-circuits as { replay }.
        const processPaid = async () => {
          const replayByTx = paymentTxId ? idemStore.findByTxId(paymentTxId) : null;
          if (replayByTx && replayByTx.report_id === id) return { replay: replayByTx };

          let feeRow;
          let settleBody = null;
          if (cfg.mode === "live" || cfg.mode === "receive") {
            if (!paymentPayload || typeof paymentPayload !== "object") {
              throw { paymentError: "Payment payload is not valid base64 JSON" };
            }
            stage(`GET /report/${id}: payment signature received, verifying via ${cfg.facilitatorName}`);
            const verify = await callFacilitator(cfg.facilitator.url, "/verify", paymentPayload, { tag: "server" });
            stage(`verify result isValid=${verify.isValid}${verify.isValid ? "" : ` reason=${verify.invalidReason || "unknown"}`}`);
            if (!verify.isValid) throw { paymentError: `Payment invalid: ${verify.invalidReason || "unknown"}` };
            // Signal 1: the Idempotency-Key, scoped by the verified
            // payer. Checked after /verify (free, moves no money) and
            // before /settle, so a re-signed retry is recognised and
            // never settled a second time.
            const payer = verify.payer || paymentPayload.payer || "unknown";
            const replayByKey = idemStore.findByKey(payer, id, idempotencyKey);
            if (replayByKey) return { replay: replayByKey };
            const settle = await callFacilitator(cfg.facilitator.url, "/settle", paymentPayload, { tag: "server" });
            stage(`settle result success=${settle.success} transaction=${settle.transaction || "none"}${settle.success ? "" : ` reason=${settle.errorReason || "unknown"}`}`);
            if (!settle.success) throw { paymentError: `Settlement failed: ${settle.errorReason || "unknown"}` };
            settleBody = settle;
            feeRow = await theRail.receiveWorkPayment({
              from: settle.payer || payer,
              amountTinybar: cfg.reportFeeTinybar,
              purpose,
              txId: settle.transaction,
            });
          } else {
            const payer = paymentPayload?.payer || "0.0.888888";
            const replayByKey = idemStore.findByKey(payer, id, idempotencyKey);
            if (replayByKey) return { replay: replayByKey };
            stage(`GET /report/${id}: mock mode, simulating settlement through the mock rail`);
            feeRow = await theRail.receiveWorkPayment({
              from: payer,
              amountTinybar: cfg.reportFeeTinybar,
              purpose,
            });
          }
          stage(`revenue recorded at ledger row #${feeRow.seq} (${feeRow.tx_id}); running the review`);
          const memo = await theDesk.review(app, { payer: feeRow.counterparty, feeRow });
          theDesk.saveMemo(memo);
          // Record the completed purchase under both signals so any
          // retry, same key, or the same signed payment replayed,
          // answers from this record instead of settling again.
          idemStore.record({
            key: idempotencyKey,
            payer: feeRow.counterparty,
            reportId: id,
            txId: settleBody?.transaction || feeRow.tx_id,
            feeSeq: feeRow.seq,
            settle: settleBody,
            memo,
          });
          return { memo, settleBody };
        };

        // Serialize concurrent purchases carrying the same key: the
        // second waits for the first, then its own dedupe checks above
        // observe the first's record and answer as a replay.
        const flightKey = idempotencyKey ? `${id}|${idempotencyKey}` : null;
        let outcome;
        try {
          if (flightKey) {
            while (inFlight.has(flightKey)) await inFlight.get(flightKey).catch(() => {});
            const run = processPaid();
            inFlight.set(flightKey, run);
            try { outcome = await run; } finally { inFlight.delete(flightKey); }
          } else {
            outcome = await processPaid();
          }
        } catch (err) {
          if (err && typeof err === "object" && "paymentError" in err) {
            return send402(id, app, err.paymentError);
          }
          throw err;
        }

        if (outcome.replay) {
          const entry = outcome.replay;
          stage(`GET /report/${id}: idempotent replay: purchase already settled as ${entry.tx_id} (fee row #${entry.fee_seq}); no new settlement, no new ledger row`);
          const headers = { "Idempotent-Replay": "true" };
          if (entry.settle) headers["PAYMENT-RESPONSE"] = Buffer.from(JSON.stringify(entry.settle), "utf8").toString("base64");
          if (entry.key) headers["Idempotency-Key"] = entry.key;
          return sendJson(200, entry.memo, headers);
        }
        const headers = outcome.settleBody
          ? { "PAYMENT-RESPONSE": Buffer.from(JSON.stringify(outcome.settleBody), "utf8").toString("base64") }
          : {};
        if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
        return sendJson(200, outcome.memo, headers);
      }

      return sendJson(404, { error: "not found" });
    } catch (err) {
      console.error(`[server ${ts()}] stage: handler FAILED: ${err?.name || "Error"}: ${err?.message || err}`);
      return sendJson(500, { error: String(err?.message || err) });
    }
  });
  return server;
}
