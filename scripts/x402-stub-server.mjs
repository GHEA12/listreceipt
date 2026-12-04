// Round-trip tooling: a minimal x402 resource server ("the provider").
//
// It sells one endpoint, GET /check, for a tiny HBAR price on
// hedera:testnet through the x402 exact scheme:
//   - no PAYMENT-SIGNATURE header -> 402 with PaymentRequired JSON whose
//     accepts[0].extra.feePayer names the facilitator's fee payer (the
//     @x402/hedera client scheme refuses to sign without it);
//   - with the header -> the payment payload is verified and settled
//     through the configured facilitator (POST /verify, POST /settle),
//     then the endpoint answers 200 with a PAYMENT-RESPONSE header
//     carrying the settle result (the client reads its transaction id).
//
// Standalone:  STUB_PAY_TO=0.0.x STUB_FEE_PAYER=0.0.y \
//              STUB_FACILITATOR_URL=https://api.testnet.blocky402.com \
//              node scripts/x402-stub-server.mjs
// Or import createStubServer() and listen on an ephemeral port, the way
// scripts/roundtrip-live.mjs does.

import { createServer } from "node:http";

// Per-call timeout for the facilitator's /verify and /settle. The first
// live round-trip (4 Dec) hung ~5 minutes somewhere past payment signing
// and died on undici's default headers timeout; every stage below now
// logs with elapsed time and each facilitator call aborts at 30s, so the
// exact hanging stage is visible in the output.
const FACILITATOR_TIMEOUT_MS = 30000;
const ts = () => new Date().toISOString();

// One facilitator call (POST /verify or POST /settle) with the x402 v2
// body shape both facilitators accept. Exported so the demo server
// (src/server.js) reuses the exact same calls and stage logging for its
// revenue leg instead of growing a second copy.
export async function callFacilitator(facilitatorUrl, path, paymentPayload, { tag = "stub", timeoutMs = FACILITATOR_TIMEOUT_MS } = {}) {
  const started = Date.now();
  console.log(`[${tag} ${ts()}] stage: facilitator ${path} -> POST ${facilitatorUrl}${path} (timeout ${timeoutMs}ms)`);
  let res;
  try {
    res = await fetch(`${facilitatorUrl}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ x402Version: 2, paymentPayload, paymentRequirements: paymentPayload.accepted }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    console.error(`[${tag} ${ts()}] stage: facilitator ${path} FAILED after ${Date.now() - started}ms: ${err?.name}: ${err?.message} (cause: ${err?.cause?.message || err?.cause || "n/a"})`);
    throw err;
  }
  const body = await res.json().catch(() => ({}));
  console.log(`[${tag} ${ts()}] stage: facilitator ${path} answered HTTP ${res.status} in ${Date.now() - started}ms`);
  if (!res.ok) throw new Error(`Facilitator ${path} answered HTTP ${res.status}: ${JSON.stringify(body).slice(0, 300)}`);
  return body;
}

export function createStubServer({ priceTinybar, payTo, feePayer, facilitatorUrl, network = "hedera:testnet", asset = "0.0.0" }) {
  if (!payTo || !feePayer || !facilitatorUrl) {
    throw new Error("createStubServer needs payTo, feePayer and facilitatorUrl.");
  }
  const requirements = {
    scheme: "exact",
    network,
    asset,
    amount: String(priceTinybar),
    payTo,
    maxTimeoutSeconds: 300,
    extra: { feePayer },
  };

  const facilitator = (path, paymentPayload) => callFacilitator(facilitatorUrl, path, paymentPayload);

  const server = createServer(async (req, res) => {
    const send = (status, obj, headers = {}) => {
      res.writeHead(status, { "Content-Type": "application/json", ...headers });
      res.end(JSON.stringify(obj));
    };
    // x402 v2 clients read PaymentRequired from the PAYMENT-REQUIRED
    // header (base64 JSON); the body alone is only a v1 fallback. Send
    // both: header for the client, body for humans.
    const send402 = (error) => {
      const paymentRequired = {
        x402Version: 2,
        error,
        resource: {
          url: `http://${req.headers.host}/check`,
          description: "ListReceipt round-trip check (Hedera testnet, HBAR)",
          mimeType: "application/json",
        },
        accepts: [requirements],
      };
      const header = Buffer.from(JSON.stringify(paymentRequired), "utf8").toString("base64");
      return send(402, paymentRequired, { "PAYMENT-REQUIRED": header });
    };
    try {
      if (req.method !== "GET" || !req.url.startsWith("/check")) {
        return send(404, { error: "not found" });
      }
      const signatureHeader = req.headers["payment-signature"] || req.headers["x-payment"];
      console.log(`[stub ${ts()}] stage: GET /check received (${signatureHeader ? "with" : "without"} payment signature)`);
      if (!signatureHeader) {
        console.log(`[stub ${ts()}] stage: answering 402`);
        return send402("Payment required");
      }
      const paymentPayload = JSON.parse(Buffer.from(signatureHeader, "base64").toString("utf8"));
      const verify = await facilitator("/verify", paymentPayload);
      console.log(`[stub ${ts()}] stage: verify result isValid=${verify.isValid}${verify.isValid ? "" : ` reason=${verify.invalidReason || "unknown"}`}`);
      if (!verify.isValid) {
        return send402(`Payment invalid: ${verify.invalidReason || "unknown"}`);
      }
      const settle = await facilitator("/settle", paymentPayload);
      console.log(`[stub ${ts()}] stage: settle result success=${settle.success} transaction=${settle.transaction || "none"}${settle.success ? "" : ` reason=${settle.errorReason || "unknown"}`}`);
      if (!settle.success) {
        return send402(`Settlement failed: ${settle.errorReason || "unknown"}`);
      }
      const paymentResponse = Buffer.from(JSON.stringify(settle), "utf8").toString("base64");
      return send(200, { ok: true, check: "roundtrip", transaction: settle.transaction, payer: settle.payer }, { "PAYMENT-RESPONSE": paymentResponse });
    } catch (err) {
      console.error(`[stub ${ts()}] stage: handler FAILED: ${err?.name || "Error"}: ${err?.message || err}`);
      return send(500, { error: String(err?.message || err) });
    }
  });
  return server;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.STUB_PORT || 8402);
  const server = createStubServer({
    priceTinybar: Number(process.env.STUB_PRICE_TINYBAR || 10000),
    payTo: process.env.STUB_PAY_TO,
    feePayer: process.env.STUB_FEE_PAYER,
    facilitatorUrl: process.env.STUB_FACILITATOR_URL || "https://api.testnet.blocky402.com",
  });
  server.listen(port, "127.0.0.1", () => {
    console.log(`x402 stub selling GET /check on http://127.0.0.1:${port}/check`);
  });
}
