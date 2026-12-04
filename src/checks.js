// The six verification checks and their deterministic scorers, ported
// faithfully from ListGuard's desk (Telegraph Hackathon Season II).
// The scoring rules are unchanged; only the rail that buys the answers
// moved (Telegraph escrow -> x402 on Hedera).
//
// Safety posture, also from ListGuard: a check whose answer is missing its
// payload is an ERROR (never a silent pass), and a sanctions match is a
// hard fail that forces REJECT at the memo level.

export const INTENTS = {
  audit: "SMART_CONTRACT_AUDIT_GENERAL",
  holders: "TOKEN_HOLDER_COUNT_GENERAL",
  treasury: "ONCHAIN_METRIC_VERIFY_GENERAL",
  sanctions: "SANCTIONS_SCREENING_MATCH_GENERAL",
  social: "SOCIAL_BOT_DETECTION_GENERAL",
  code: "CODE_REVIEW_GENERAL",
};

export const CHECK_DEFS = [
  { id: "audit", title: "Smart contract audit", intent: INTENTS.audit },
  { id: "holders", title: "Holder concentration", intent: INTENTS.holders },
  { id: "treasury", title: "Treasury state", intent: INTENTS.treasury },
  { id: "sanctions", title: "Sanctions screening", intent: INTENTS.sanctions },
  { id: "social", title: "Social authenticity", intent: INTENTS.social },
  { id: "code", title: "Code review", intent: INTENTS.code },
];

export function validateApplication(app) {
  const problems = [];
  if (!app || typeof app !== "object") problems.push("application must be a JSON object");
  if (!app?.project) problems.push("project (name) is required");
  if (!app?.token?.address || !/^0x[0-9a-fA-F]{40}$/.test(app.token.address)) problems.push("token.address must be a 0x address");
  if (!Array.isArray(app?.entities) || app.entities.length === 0) problems.push("entities: at least one project/team entity name is required (sanctions screening)");
  if (!app?.social) problems.push("social (project social handle) is required");
  return problems;
}

// The answer's useful payload, wherever the provider nested it.
export function answerOf(body) {
  if (!body || typeof body !== "object") return {};
  return body.answer && typeof body.answer === "object" ? body.answer
    : body.result && typeof body.result === "object" ? body.result
    : body;
}

const textOf = (v) => JSON.stringify(v ?? "").toLowerCase();

export const scorers = {
  audit(body) {
    const a = answerOf(body);
    const rating = String(a.risk_rating || a.overall_risk || a.rating || a.risk || "");
    const t = textOf(a);
    if (rating) {
      // A structured rating decides on its own; the free-text summary often
      // mentions severity words while negating them ("no critical findings").
      if (/critical|high/.test(rating.toLowerCase())) return { status: "fail", detail: `Audit risk rating: ${rating}.` };
      if (/medium|moderate/.test(rating.toLowerCase())) return { status: "warn", detail: `Audit risk rating: ${rating}.` };
      if (/low/.test(rating.toLowerCase())) return { status: "pass", detail: `Audit risk rating: ${rating}.` };
    }
    if (/\bcritical\b/.test(t) && /finding|vulnerabilit|issue|risk/.test(t) && !/no critical|not critical|zero critical/.test(t)) {
      return { status: "fail", detail: "Audit answer reports critical-level risk." };
    }
    if (/\bhigh severity\b|\breentrancy\b|\baccess control\b/.test(t)) return { status: "warn", detail: "Audit answer mentions high-severity classes (reentrancy / access control / high severity); unstructured answer, human review advised." };
    return { status: "warn", detail: "Audit answer was unstructured; no explicit risk rating could be extracted." };
  },
  holders(body) {
    const a = answerOf(body);
    const n = Number(a.holders_count ?? a.holder_count ?? a.holders);
    if (!Number.isFinite(n)) return { status: "error", detail: "Holder count missing from the answer." };
    if (n >= 1000) return { status: "pass", detail: `${n} distinct holders.` };
    if (n >= 100) return { status: "warn", detail: `Only ${n} distinct holders: thin distribution.` };
    return { status: "fail", detail: `Only ${n} distinct holders: extreme concentration for a listing.` };
  },
  treasury(body) {
    const a = answerOf(body);
    const bal = Number(a.balance_gwei ?? NaN);
    const tx = Number(a.tx_count ?? NaN);
    if (!Number.isFinite(bal) && !Number.isFinite(tx)) return { status: "error", detail: "Treasury read returned no balance or transaction count." };
    if ((tx === 0 || !Number.isFinite(tx)) && (bal === 0 || !Number.isFinite(bal))) {
      return { status: "warn", detail: "Treasury address shows no balance and no transactions at the checked block: dormant or wrong address." };
    }
    return { status: "pass", detail: `Treasury live on chain (balance ${Number.isFinite(bal) ? bal + " gwei" : "?"}, tx count ${Number.isFinite(tx) ? tx : "?"}).` };
  },
  sanctions(body) {
    const a = answerOf(body);
    const score = Number(a.match_score ?? NaN);
    const matches = Array.isArray(a.matches) ? a.matches.length : 0;
    if (a.matched === true || (Number.isFinite(score) && score >= 0.8) || matches > 0) {
      return { status: "fail", detail: `Sanctions match reported (matched=${a.matched}, score=${Number.isFinite(score) ? score : "?"}, matches=${matches}).` };
    }
    if (Number.isFinite(score) && score >= 0.5) return { status: "warn", detail: `Partial sanctions similarity (score ${score}) with no confirmed match.` };
    return { status: "pass", detail: "No sanctions match." };
  },
  social(body) {
    const a = answerOf(body);
    const verdict = String(a.verdict || "");
    const score = Number(a.bot_score ?? NaN);
    if (/likely bot/i.test(verdict) || (Number.isFinite(score) && score > 0.7)) return { status: "fail", detail: `Social account judged likely automated (verdict: ${verdict || "?"}, bot score ${Number.isFinite(score) ? score : "?"}).` };
    if (/possibly|uncertain|insufficient/i.test(verdict) || (Number.isFinite(score) && score > 0.4)) return { status: "warn", detail: `Social authenticity uncertain (verdict: ${verdict || "?"}, bot score ${Number.isFinite(score) ? score : "?"}).` };
    if (/likely human/i.test(verdict) || Number.isFinite(score)) return { status: "pass", detail: `Social account judged likely human (verdict: ${verdict || "?"}, bot score ${Number.isFinite(score) ? score : "?"}).` };
    return { status: "error", detail: "Social answer carried no verdict or bot score." };
  },
  code(body) {
    const a = answerOf(body);
    const verdict = String(a.verdict || "");
    const findings = Array.isArray(a.findings) ? a.findings : [];
    const severe = findings.some((f) => /critical|high/i.test(String(f?.severity || f)));
    if (/request changes/i.test(verdict)) {
      return severe
        ? { status: "fail", detail: `Code review requests changes with high-severity findings (${findings.length} findings).` }
        : { status: "warn", detail: `Code review requests changes (${findings.length} findings).` };
    }
    if (/approve/i.test(verdict)) return { status: "pass", detail: `Code review verdict: ${verdict}.` };
    if (/comment/i.test(verdict)) return { status: "warn", detail: `Code review verdict: ${verdict}.` };
    return { status: "error", detail: "Code review answer carried no verdict." };
  },
};
