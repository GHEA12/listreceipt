// Demo server entry point: the ListReceipt public page + paid report
// endpoint (src/server.js).
//
// Run:  node scripts/demo-server.mjs
//       LISTRECEIPT_DEMO_PORT=8403 LISTRECEIPT_DEMO_HOST=127.0.0.1 \
//         node scripts/demo-server.mjs
//
// Mock mode (the default) needs no account and no network: the report
// endpoint still issues its 402 and settles simulated payments through
// the mock rail. Live mode (LISTRECEIPT_MODE=live, agent account and
// key in .env) verifies and settles real client payments through the
// configured facilitator and can spend. Receive mode
// (LISTRECEIPT_MODE=receive, agent account only — no key) is the public
// demo's mode: real client payments in through the facilitator, spend
// side disabled. The account and key come from .env via src/config.js —
// this script never reads or prints the key itself.

import { config } from "../src/config.js";
import { createDemoServer } from "../src/server.js";

// Port: a platform-assigned PORT (Render and most PaaS hosts) wins, then
// the explicit demo port, then the local default. Host likewise: bind
// publicly only when a platform PORT is present, so local runs stay
// loopback-only unless LISTRECEIPT_DEMO_HOST says otherwise.
const port = Number(process.env.PORT || process.env.LISTRECEIPT_DEMO_PORT || 8403);
const host = process.env.LISTRECEIPT_DEMO_HOST || (process.env.PORT ? "0.0.0.0" : "127.0.0.1");
const server = createDemoServer({ cfg: config });
server.listen(port, host, () => {
  console.log(`ListReceipt demo server: http://${host}:${port}/ (mode: ${config.mode}, network: ${config.network}, facilitator: ${config.facilitatorName}, agent: ${config.agentAccount})`);
  console.log(`Paid reports: GET /report/<id> — ids from examples/ (e.g. /report/application), ${config.reportFeeTinybar} tinybar each`);
});
