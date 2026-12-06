// ListReceipt configuration. Defaults run the whole desk in MOCK mode:
// no Hedera account, no network, no funds. Live mode (x402 on Hedera
// testnet) activates only when LISTRECEIPT_MODE=live and an agent account
// created during the event is configured. RECEIVE mode
// (LISTRECEIPT_MODE=receive) is the receive-only live mode for the public
// demo: real payment requirements and facilitator verify/settle for the
// revenue leg, with the spend side disabled: it needs the agent account
// (for payTo) but NEVER the agent private key, so it is the only live
// flavour allowed on a public host.
//
// Facilitator facts verified live 4 Dec 2026 (see ../FOUNDATION-BRIEF.md):
// both serve hedera:testnet with the x402 exact scheme, no API key.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const ROOT = new URL("..", import.meta.url).pathname;

export function loadEnvFile(path = join(ROOT, ".env")) {
  if (!existsSync(path)) return;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
  }
}
loadEnvFile();

const num = (raw, fallback) => {
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
};

export const FACILITATORS = {
  blocky402: { url: "https://api.testnet.blocky402.com", feePayer: "0.0.7162784" },
  x402org: { url: "https://x402.org/facilitator", feePayer: "0.0.9185802" },
};

// Prices in tinybar (HBAR, asset 0.0.0: no token association needed).
// Mirrors ListGuard's shape: one expensive audit check, the rest cheap.
export const CHECK_PRICES_TINYBAR = {
  audit: 50000,
  holders: 10000,
  treasury: 10000,
  sanctions: 10000,
  social: 10000,
  code: 10000,
};

const facilitatorName = process.env.LISTRECEIPT_FACILITATOR || "blocky402";

export const config = {
  mode: (process.env.LISTRECEIPT_MODE || "mock").toLowerCase(), // mock | live | receive
  network: "hedera:testnet",
  asset: "0.0.0", // HBAR
  // The agent's own account. Mock mode uses a clearly fake placeholder;
  // the real one comes from the Hedera Portal signup (portal.hedera.com).
  agentAccount: process.env.LISTRECEIPT_AGENT_ACCOUNT || "0.0.999999",
  agentPrivateKey: process.env.LISTRECEIPT_AGENT_PRIVATE_KEY || "",
  facilitator: FACILITATORS[facilitatorName] || FACILITATORS.blocky402,
  facilitatorName: FACILITATORS[facilitatorName] ? facilitatorName : "blocky402",
  // What a client pays the desk for one verification report.
  reportFeeTinybar: num(process.env.LISTRECEIPT_REPORT_FEE_TINYBAR, 150000),
  prices: CHECK_PRICES_TINYBAR,
  // Spend safety: enforced inside the rail before any payment is made.
  // Both caps bound what the desk spends BUYING CHECKS; the daily figure
  // is check purchases only (see Ledger.checkSpentTodayTinybar): other
  // spend, e.g. a swap purchase, is accounted in the ledger totals but
  // does not consume the check budget.
  maxPerCheckTinybar: num(process.env.LISTRECEIPT_MAX_PER_CHECK_TINYBAR, 100000),
  maxPerDayTinybar: num(process.env.LISTRECEIPT_MAX_PER_DAY_TINYBAR, 5000000),
  ledgerDir: process.env.LISTRECEIPT_LEDGER_DIR || join(ROOT, "ledger"),
};

export const isMockAccount = (account) => !account || account === "0.0.999999";
