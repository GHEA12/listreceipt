# ListReceipt

**A verification desk for freelancer listings and invoices, rebuilt on Hedera x402.**

A client pays ListReceipt a fee for a listing risk report. The desk then buys the
six verification checks it needs — smart-contract audit, holder concentration,
treasury state, sanctions screening, social authenticity, code review — as
x402-paid inputs from provider services, scores every answer with deterministic
rules, and issues a receipt: a risk memo chained into a public revenue/cost
ledger where every payment in and out carries a HashScan link.

ListReceipt is the ListGuard desk pattern (Telegraph Hackathon Season II)
ported to Hedera's x402 payment rail.

## Prize targeted

**ETHGlobal Agentic Markets — Hedera: Most Profitable Agent** ($7,000 pool).
The desk is an agent with its own Hedera account that both **earns** (report
fees from clients) and **spends** (x402 payments for its check inputs), with the
full revenue/cost ledger viewable via HashScan links.

## Economic model

All amounts in tinybar (HBAR, asset `0.0.0` — no token association needed):

| Item | Price |
| --- | --- |
| Verification report fee (client → desk) | 150,000 |
| Smart contract audit check | 50,000 |
| Holder concentration check | 10,000 |
| Treasury state check | 10,000 |
| Sanctions screening (per entity) | 10,000 |
| Social authenticity check | 10,000 |
| Code review check | 10,000 |
| **Standard six-check run cost** | **100,000** |
| **Margin on a standard report** | **+50,000** |

Spend safety, enforced inside the payment rail *before* any payment is made:
per-check cap 100,000 tinybar, per-day cap 5,000,000 tinybar (both
configurable). A check that errors is marked ERROR and forces MANUAL REVIEW —
it never silently passes. A sanctions match is a hard REJECT.

## How it works

1. **Application in.** A listing application (project, token, entities,
   treasury, social, code) is validated. Invalid applications are rejected
   before any money moves.
2. **Fee in.** The client pays the report fee to the desk's Hedera
   account through the desk's own x402-protected report endpoint
   (`GET /report/:id` on the demo server — see below); the settlement is
   the revenue leg, recorded in the ledger.
3. **Checks bought.** The desk buys the six checks through the x402 exact
   scheme on `hedera:testnet`, settled by a facilitator — Blocky402 testnet
   (`https://api.testnet.blocky402.com`, fee payer `0.0.7162784`) primary,
   x402.org (`https://x402.org/facilitator`, fee payer `0.0.9185802`) as
   fallback. Each purchase is a cost leg in the ledger.
4. **Receipt out.** Answers are scored deterministically (fail −40, warn −12,
   error −8 from 100; LIST / MANUAL REVIEW / REJECT). The memo is hashed and
   anchored to the ledger head before and after the run, so the receipt is
   verifiable against the hash-chained ledger.

## The ledger

`ledger/ledger.jsonl` is append-only. Every row records direction (in/out),
counterparty, amount, purpose, transaction id and a HashScan transaction URL,
and is hash-chained: each row carries the previous row's SHA-256 hash, so any
later edit breaks the chain and is detectable (`node src/cli.js ledger`
verifies it).

## Mock mode vs live mode

The desk runs behind one switch, `LISTRECEIPT_MODE`:

| | Mock (default today) | Live |
| --- | --- | --- |
| Payments | Settle instantly in-process | x402 exact scheme via `@x402/hedera` 2.32.0 + `@x402/fetch`, settled by the facilitator on Hedera testnet |
| Check answers | Canned provider answers (same shapes as the real services) | Real provider endpoints answering 402 |
| Ledger rows | Same shape as live, `mode: "mock"`, HashScan links labelled mock | Real transaction ids and HashScan links |
| Account | Placeholder `0.0.999999` unless one is configured | The agent's own testnet account |

Nothing in mock mode touches a network. Live mode is wired in `src/x402.js`
against the verified facilitator facts and activates once the agent account
exists (see Next steps).

## Run it

```bash
node --test                                          # the test suite
node src/cli.js review examples/application.json      # a clean listing -> LIST
node src/cli.js review examples/application-sanctions.json
node src/cli.js ledger                                # print + verify the ledger
node scripts/demo-server.mjs                          # the demo server (below)
```

No dependencies are needed for mock mode or the tests. Live mode needs
`npm install` (the `@x402/*` packages) plus a funded agent account.

## The demo server

`scripts/demo-server.mjs` serves the desk's public face and its revenue
leg in one process (source: `src/server.js`):

```bash
node scripts/demo-server.mjs        # http://127.0.0.1:8403/
LISTRECEIPT_DEMO_PORT=8403 LISTRECEIPT_DEMO_HOST=127.0.0.1 node scripts/demo-server.mjs
```

Endpoints:

- **`GET /`** — the demo page: what ListReceipt is, the desk's latest
  review summary (from the newest memo saved next to the ledger), and
  the live ledger rendered as a table — seq, time, direction, purpose,
  counterparty, amount in tinybar and HBAR, HashScan link per row — with
  totals (total revenue, total cost, profit) and the hash-chain
  verification status.
- **`GET /report/:id`** — the paid verification report for one of the
  `examples/` applications; the id is the example's file stem
  (`application`, `application-sanctions`). It is x402-protected exactly
  the way the desk pays its providers:
  - without a payment it answers **402** with the PaymentRequired JSON
    in the base64 `PAYMENT-REQUIRED` header (and the body), priced at
    `LISTRECEIPT_REPORT_FEE_TINYBAR` (150,000 tinybar) in HBAR, `payTo`
    the agent account;
  - with a `PAYMENT-SIGNATURE` header it verifies and settles through
    the configured facilitator (the stub provider's `/verify` → `/settle`
    calls), appends the **revenue row** to the ledger (real transaction
    id + HashScan link, `hashscan_mock: false`), runs the review and
    returns the risk memo as JSON, with the settle result echoed in a
    `PAYMENT-RESPONSE` header.

The fee is recorded once, by the endpoint, and handed to the desk as its
fee row — the desk's six check purchases keep flowing through the rail
and its spend caps as usual.

Mock mode keeps the whole flow demoable offline: the 402 is still
issued, and any `PAYMENT-SIGNATURE` header is accepted as a simulated
payment that settles instantly through the mock rail (the revenue row is
mock-labelled, like every mock row). Live mode needs a real x402 client
(e.g. `@x402/fetch`) to sign — a mock payload is rejected by the
facilitator there, which is the correct answer.

```bash
curl -i http://127.0.0.1:8403/report/application     # 402 + PAYMENT-REQUIRED
curl http://127.0.0.1:8403/report/application \
  -H "PAYMENT-SIGNATURE: <base64 payment payload>"  # the report (mock mode: any payload)
```

## Submission notes

- Event: ETHGlobal Agentic Markets (4–7 Dec 2026); submission deadline
  Mon 7 Dec 2026, 00:00 WIB.
- Prize selected on the dashboard: Hedera — Most Profitable Agent.
- Payout / refund wallet on file (EVM): `0x309DcaD7bd96C2d013a83c6d4273C0b3f267Ed89`
- The agent's Hedera account must be created during the event and is separate
  from the builder's wallets; the revenue leg must come from a counterparty
  other than the builder.

## Next steps (live legs)

1. ~~Create the agent's Hedera testnet account~~ — done 4 Dec 2026
   (testnet account in `.env`).
2. ~~Facilitator round-trip~~ — the spend leg settled live on Hedera
   testnet via Blocky402 (see the first row of the ledger); the revenue
   leg is built (the demo server's `/report/:id` endpoint) and its live
   settle is exercised from a second network, since this sandbox's
   egress stalls the facilitators' `POST /verify`.
3. Sat 5 Dec: live demo deployment of the demo server.
4. Sun 6 Dec: revenue leg from a genuinely external counterparty, demo video
   with the builder's real voice, submit as Final.
