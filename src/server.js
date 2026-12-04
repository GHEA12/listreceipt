// The ListReceipt demo server: the desk's public face, and its revenue leg.
//
//   GET /             — the demo page: what ListReceipt is, the desk's
//                       latest review, and the live ledger rendered as a
//                       table with totals and the hash-chain status.
//   GET /report/:id   — the paid verification report for one of the
//                       examples/ applications (the id is the example's
//                       file stem: "application", "application-sanctions"),
//                       protected by x402 exactly the way the desk pays
//                       its providers:
//                         no payment  -> 402 + PAYMENT-REQUIRED header
//                         with payment -> verify + settle through the
//                           configured facilitator, append the REVENUE
//                           row, run the review, return the memo JSON.
//
// The payment dance mirrors the proven stub provider
// (scripts/x402-stub-server.mjs): PaymentRequired travels in the base64
// PAYMENT-REQUIRED header (body too, for humans), the facilitator calls
// are the stub's own callFacilitator, and a successful settle is echoed
// in a PAYMENT-RESPONSE header.
//
// Modes: in live mode the payment is real — verify/settle run against
// the configured facilitator and the revenue row carries the settled
// transaction id. In mock mode the 402 is still issued, and any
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
      ? `<a href="${esc(r.hashscan_url)}">${esc(r.tx_id)}</a>${r.hashscan_mock ? " (mock)" : ""}`
      : esc(r.tx_id);
    return `<tr>
      <td>${r.seq}</td>
      <td>${esc(String(r.ts).replace("T", " ").replace(/\..*$/, " UTC"))}</td>
      <td>${r.direction === "in" ? "in · revenue" : "out · cost"}</td>
      <td>${esc(r.purpose)}</td>
      <td><code>${esc(r.counterparty)}</code></td>
      <td class="num">${sign}${Number(r.amount_tinybar).toLocaleString("en-US")} tinybar<br><span class="muted">${sign}${hbar(r.amount_tinybar)}</span></td>
      <td>${link}</td>
    </tr>`;
  }).join("\n");

  const memoHtml = memo ? `
    <p><strong>${esc(memo.application.project)}</strong></p>
    <p>Recommendation: <strong>${esc(memo.recommendation)}</strong> · Risk score: ${memo.risk_score}/100 · Generated: ${esc(memo.generated_at)}</p>
    <p>Fee ${Number(memo.totals.revenue_tinybar).toLocaleString("en-US")} tinybar · Checks ${Number(memo.totals.cost_tinybar).toLocaleString("en-US")} tinybar · Margin ${Number(memo.totals.profit_tinybar).toLocaleString("en-US")} tinybar</p>
    <p class="muted">Memo hash <code>${esc(String(memo.receipt?.memo_hash || "").slice(0, 16))}…</code> · Fee ledger row #${memo.receipt?.fee_ledger_seq}</p>`
    : `<p class="muted">No reviews yet. Buy a report below and the first memo lands here.</p>`;

  const reportsHtml = [...applications.entries()].map(([id, app]) => `
    <li>
      <strong><code>GET /report/${esc(id)}</code></strong> — ${esc(app.project)}<br>
      <span class="muted">Price: ${cfg.reportFeeTinybar.toLocaleString("en-US")} tinybar (${hbar(cfg.reportFeeTinybar)}) in HBAR, payTo <code>${esc(cfg.agentAccount)}</code></span><br>
      <button onclick="buyReport('${esc(id)}', 'out-${esc(id)}')">Buy this report (${cfg.mode === "mock" ? "mock payment" : "x402"})</button>
      <pre id="out-${esc(id)}" class="result"></pre>
    </li>`).join("\n");

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>ListReceipt — verification desk on Hedera x402</title>
<style>
  body { font-family: system-ui, sans-serif; margin: 2rem auto; max-width: 62rem; padding: 0 1rem; line-height: 1.45; }
  table { border-collapse: collapse; width: 100%; font-size: 0.9rem; }
  th, td { border-bottom: 1px solid #ccc; padding: 0.35rem 0.5rem; text-align: left; vertical-align: top; }
  td.num { text-align: right; white-space: nowrap; }
  .muted { color: #666; font-size: 0.85em; }
  .card { border: 1px solid #ddd; border-radius: 8px; padding: 1rem 1.25rem; margin: 1rem 0; }
  .ok { color: #0a7a2f; font-weight: 600; }
  .broken { color: #b00020; font-weight: 600; }
  pre.result { white-space: pre-wrap; word-break: break-word; max-height: 20rem; overflow: auto; font-size: 0.78rem; }
  code { font-size: 0.9em; }
</style>
</head>
<body>
<h1>ListReceipt</h1>
<p><strong>A verification desk for freelancer listings and invoices, on Hedera x402.</strong>
A client pays the desk a fee for a listing risk report. The desk buys the six verification
checks it needs — audit, holders, treasury, sanctions, social, code — as x402-paid inputs,
scores every answer with deterministic rules, and issues a receipt anchored to a public,
hash-chained revenue/cost ledger. Every payment in and out carries a HashScan link.</p>
<p class="muted">Mode: <strong>${esc(cfg.mode)}</strong> · Network: ${esc(cfg.network)} (HBAR, asset 0.0.0) ·
Agent account: <code>${esc(cfg.agentAccount)}</code> · Facilitator: ${esc(cfg.facilitatorName)} (${esc(cfg.facilitator.url)})</p>

<div class="card">
  <h2>Latest review</h2>
  ${memoHtml}
</div>

<div class="card">
  <h2>The ledger</h2>
  <p>Chain verification: ${verdict.ok
    ? `<span class="ok">OK</span> (${verdict.rows} rows — every hash links to the previous row)`
    : `<span class="broken">BROKEN at row ${verdict.brokenAt} (${esc(verdict.reason)})</span>`}</p>
  <p>Totals: revenue <strong>${totals.revenue_tinybar.toLocaleString("en-US")} tinybar</strong> (${hbar(totals.revenue_tinybar)}) ·
  cost <strong>${totals.cost_tinybar.toLocaleString("en-US")} tinybar</strong> (${hbar(totals.cost_tinybar)}) ·
  profit <strong>${totals.profit_tinybar.toLocaleString("en-US")} tinybar</strong> (${hbar(totals.profit_tinybar)})</p>
  <table>
    <thead><tr><th>#</th><th>Time</th><th>Direction</th><th>Purpose</th><th>Counterparty</th><th>Amount</th><th>Transaction</th></tr></thead>
    <tbody>
${rowHtml || `<tr><td colspan="7" class="muted">No payments recorded yet.</td></tr>`}
    </tbody>
  </table>
</div>

<div class="card">
  <h2>Buy a verification report</h2>
  <p>Each report is an x402-protected endpoint: ask without paying and it answers
  <code>402</code> with a <code>PAYMENT-REQUIRED</code> header; pay the fee and it settles,
  records the revenue in the ledger above, runs the six checks and returns the risk memo as JSON.</p>
  <ul>
${reportsHtml}
  </ul>
  <p class="muted">With curl:
  <code>curl -i &lt;this-server&gt;/report/application</code> shows the 402;
  in mock mode any <code>PAYMENT-SIGNATURE</code> header settles instantly through the mock rail,
  while live mode needs a real x402 client (e.g. <code>@x402/fetch</code>) — a mock payload is
  rejected by the facilitator there, which is the correct answer. Reload this page after a
  purchase to see the new ledger rows and the latest review.</p>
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

  const requirements = {
    scheme: "exact",
    network: cfg.network,
    asset: cfg.asset,
    amount: String(cfg.reportFeeTinybar),
    payTo: cfg.agentAccount,
    maxTimeoutSeconds: 300,
    extra: { feePayer: cfg.facilitator.feePayer },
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
          description: `ListReceipt verification report — ${app.project}`,
          mimeType: "application/json",
        },
        accepts: [requirements],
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

        const purpose = `Verification report fee — ${app.project}`;
        let feeRow;
        let settleBody = null;
        if (cfg.mode === "live") {
          if (!paymentPayload || typeof paymentPayload !== "object") {
            return send402(id, app, "Payment payload is not valid base64 JSON");
          }
          stage(`GET /report/${id}: payment signature received, verifying via ${cfg.facilitatorName}`);
          const verify = await callFacilitator(cfg.facilitator.url, "/verify", paymentPayload, { tag: "server" });
          stage(`verify result isValid=${verify.isValid}${verify.isValid ? "" : ` reason=${verify.invalidReason || "unknown"}`}`);
          if (!verify.isValid) return send402(id, app, `Payment invalid: ${verify.invalidReason || "unknown"}`);
          const settle = await callFacilitator(cfg.facilitator.url, "/settle", paymentPayload, { tag: "server" });
          stage(`settle result success=${settle.success} transaction=${settle.transaction || "none"}${settle.success ? "" : ` reason=${settle.errorReason || "unknown"}`}`);
          if (!settle.success) return send402(id, app, `Settlement failed: ${settle.errorReason || "unknown"}`);
          settleBody = settle;
          feeRow = await theRail.receiveWorkPayment({
            from: settle.payer || paymentPayload.payer || "unknown",
            amountTinybar: cfg.reportFeeTinybar,
            purpose,
            txId: settle.transaction,
          });
        } else {
          stage(`GET /report/${id}: mock mode, simulating settlement through the mock rail`);
          feeRow = await theRail.receiveWorkPayment({
            from: paymentPayload?.payer || "0.0.888888",
            amountTinybar: cfg.reportFeeTinybar,
            purpose,
          });
        }
        stage(`revenue recorded at ledger row #${feeRow.seq} (${feeRow.tx_id}); running the review`);
        const memo = await theDesk.review(app, { payer: feeRow.counterparty, feeRow });
        theDesk.saveMemo(memo);
        const headers = settleBody
          ? { "PAYMENT-RESPONSE": Buffer.from(JSON.stringify(settleBody), "utf8").toString("base64") }
          : {};
        return sendJson(200, memo, headers);
      }

      return sendJson(404, { error: "not found" });
    } catch (err) {
      console.error(`[server ${ts()}] stage: handler FAILED: ${err?.name || "Error"}: ${err?.message || err}`);
      return sendJson(500, { error: String(err?.message || err) });
    }
  });
  return server;
}
