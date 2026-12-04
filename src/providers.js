// Check providers: the services the desk buys its six checks from.
//
// Mock mode (today): canned answers with the same shapes ListGuard's mock
// node returned, so the desk, the scorers and the ledger all run end to
// end with no network. Each provider carries a (mock) Hedera account id so
// the ledger's counterparty field means the same thing it will live.
//
// Live mode (later): each provider is an HTTP endpoint that answers 402
// and is paid through the x402 rail; see x402.js. The desk only ever sees
// { answer } from a provider, in both modes.

const CLEAN_ANSWERS = {
  audit: { risk_rating: "low", summary: "No critical or high findings." },
  holders: { holders_count: 5432, token_symbol: "EXM" },
  treasury: { balance_gwei: 123456, tx_count: 42 },
  sanctions: { matched: false, matches: [], match_score: 0.02, lists: ["OFAC SDN"] },
  social: { verdict: "Likely human", bot_score: 0.08, signals: ["regular posting cadence"] },
  code: { verdict: "Approve", findings: [], summary: "Clean." },
};

// Names the mock sanctions provider reports as listed. Mirrors the two
// known test cases: ListGuard's unit test ("Bad Actor") and its sanctions
// example application ("Lazarus Group").
const SANCTIONED_NAME = /lazarus|bad actor/i;

export const PROVIDERS = {
  audit: { name: "AuditDesk Service", account: "0.0.900001" },
  holders: { name: "HolderScan Service", account: "0.0.900002" },
  treasury: { name: "TreasuryLens Service", account: "0.0.900003" },
  sanctions: { name: "Screening Service", account: "0.0.900004" },
  social: { name: "SocialSignal Service", account: "0.0.900005" },
  code: { name: "CodeReview Service", account: "0.0.900006" },
};

export class MockProviders {
  /** Run one check and return its raw answer body. */
  async run(checkId, ask = {}) {
    if (checkId === "sanctions") {
      const name = ask?.params?.name || "";
      if (SANCTIONED_NAME.test(name)) {
        return { matched: true, matches: [{ name, list: "OFAC SDN" }], match_score: 0.97, lists: ["OFAC SDN"] };
      }
      return { ...CLEAN_ANSWERS.sanctions };
    }
    const answer = CLEAN_ANSWERS[checkId];
    if (!answer) throw new Error(`Unknown check: ${checkId}`);
    return { ...answer };
  }

  providerOf(checkId) {
    return PROVIDERS[checkId];
  }
}
