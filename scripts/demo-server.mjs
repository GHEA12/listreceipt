// Demo server entry point: the ListReceipt public page + paid report
// endpoint (src/server.js).
//
// Run:  node scripts/demo-server.mjs
//       LISTRECEIPT_DEMO_PORT=8403 LISTRECEIPT_DEMO_HOST=127.0.0.1 \
//         node scripts/demo-server.mjs
//
// Mock mode (the default) needs no account and no network: the report
// endpoint still issues its 402 and settles simulated payments through
// the mock rail. Live mode (LISTRECEIPT_MODE=live, agent account in
// .env) verifies and settles real client payments through the
// configured facilitator. The account and key come from .env via
// src/config.js — this script never reads or prints the key itself.

import { config } from "../src/config.js";
import { createDemoServer } from "../src/server.js";

const port = Number(process.env.LISTRECEIPT_DEMO_PORT || 8403);
const host = process.env.LISTRECEIPT_DEMO_HOST || "127.0.0.1";
const server = createDemoServer({ cfg: config });
server.listen(port, host, () => {
  console.log(`ListReceipt demo server: http://${host}:${port}/ (mode: ${config.mode}, network: ${config.network}, facilitator: ${config.facilitatorName}, agent: ${config.agentAccount})`);
  console.log(`Paid reports: GET /report/<id> — ids from examples/ (e.g. /report/application), ${config.reportFeeTinybar} tinybar each`);
});
