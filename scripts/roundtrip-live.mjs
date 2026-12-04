// Round-trip tooling: the first LIVE x402 payment on Hedera testnet.
//
// Starts the stub provider (scripts/x402-stub-server.mjs) on an ephemeral
// localhost port, priced at PRICE_TINYBAR HBAR payable to the agent's own
// account, then runs the project's LiveRail as the buyer: the desk pays
// the stub through the configured facilitator (Blocky402 testnet by
// default; LISTRECEIPT_FACILITATOR=x402org for the fallback), and the
// settlement lands in the project ledger as a live cost row with the real
// transaction id and HashScan link.
//
// Run:  LISTRECEIPT_MODE=live node scripts/roundtrip-live.mjs
// The agent account and key come from .env via src/config.js — this
// script never reads or prints the key itself.
//
// LISTRECEIPT_PAYTO_ACCOUNT overrides who gets paid (default: the agent
// itself). A self-payment can never settle: the SDK coalesces the
// -amount/+amount transfers for one account into a single net-0 entry,
// and both facilitators reject it as amount_mismatch (proven live
// 4 Dec 2026). Real runs therefore name a distinct provider account.

import { config } from "../src/config.js";
import { createRail } from "../src/x402.js";
import { Ledger } from "../src/ledger.js";
import { createStubServer } from "./x402-stub-server.mjs";

const PRICE_TINYBAR = 10000; // 0.0001 HBAR — well inside the per-check cap
const payToAccount = process.env.LISTRECEIPT_PAYTO_ACCOUNT || config.agentAccount;
const ts = () => new Date().toISOString();
const runStarted = Date.now();
const stage = (msg) => console.log(`[driver ${ts()}] stage: ${msg} (+${Date.now() - runStarted}ms)`);

if (config.mode !== "live") {
  console.error("Refusing to run: LISTRECEIPT_MODE is not 'live'. Run with LISTRECEIPT_MODE=live.");
  process.exit(1);
}
stage(`run start (mode=live, facilitator=${config.facilitatorName})`);

const server = createStubServer({
  priceTinybar: PRICE_TINYBAR,
  payTo: payToAccount,
  feePayer: config.facilitator.feePayer,
  facilitatorUrl: config.facilitator.url,
  network: config.network,
  asset: config.asset,
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const { port } = server.address();
const endpoint = `http://127.0.0.1:${port}/check`;
console.log(`Stub provider at ${endpoint} (price ${PRICE_TINYBAR} tinybar, payTo ${payToAccount}, facilitator ${config.facilitatorName} ${config.facilitator.url})`);

try {
  stage("creating live rail");
  const rail = createRail(config);
  stage("buyCheck start (client fetch -> 402 -> sign -> retry -> stub verify/settle)");
  const { payment, body } = await rail.buyCheck({
    checkId: "roundtrip",
    provider: { name: "RoundTripStub", account: payToAccount },
    amountTinybar: PRICE_TINYBAR,
    endpoint,
  });
  stage("buyCheck done");
  console.log("Provider body:", JSON.stringify(body));
  console.log("Ledger row:", JSON.stringify(payment, null, 2));
  const ledger = new Ledger(config.ledgerDir);
  console.log("Ledger verify:", JSON.stringify(ledger.verify()));
  console.log("Ledger totals:", JSON.stringify(ledger.totals()));
  stage("run complete");
} catch (err) {
  console.error(`[driver ${ts()}] stage: run FAILED after ${Date.now() - runStarted}ms: ${err?.name || "Error"}: ${err?.message || err} (cause: ${err?.cause?.name || ""} ${err?.cause?.message || err?.cause || ""})`);
  process.exitCode = 1;
} finally {
  server.close();
}
