import { test } from "node:test";
import assert from "node:assert/strict";
import { grossMarginReported } from "../lib/edgar-metrics.js";
import { assembleMandateInputs } from "../lib/mandate-evidence.js";
import { scoreMandateCandidate } from "../lib/mandate-score.js";
import { computeMandateScore, normalizeMandateInputs } from "../lib/pitch-lab/mandate-score.js";

// Gross margin "not applicable": a company that files no gross-profit / cost-of-revenue
// line (energy producers, banks, many service companies) has the metric left out of its
// rating instead of counted as missing, and the 80-point rule becomes 80% of applicable.

const usd = (...ends) => ({ units: { USD: ends.map((end) => ({ end, val: 1 })) } });
const facts = (gaap) => ({ facts: { "us-gaap": gaap } });

test("grossMarginReported: true / false / null from the filed concepts", () => {
  const revenue = usd("2024-12-31", "2025-12-31", "2026-09-30");
  assert.equal(grossMarginReported(facts({ Revenues: revenue, GrossProfit: usd("2026-09-30") })), true);
  assert.equal(grossMarginReported(facts({ Revenues: revenue, CostOfRevenue: usd("2025-06-30") })), true);
  // EOG-like: revenue, no gross-margin line at all.
  assert.equal(grossMarginReported(facts({ Revenues: revenue })), false);
  // Stopped reporting it more than 3 years before the newest revenue: no longer reported.
  assert.equal(grossMarginReported(facts({ Revenues: revenue, GrossProfit: usd("2022-12-31") })), false);
  // No revenue: cannot judge.
  assert.equal(grossMarginReported(facts({ GrossProfit: usd("2026-09-30") })), null);
  assert.equal(grossMarginReported(null), null);
});

const base = {
  revYoY: 0.2, revAccel: 0.05, epsYoY: 0.2, epsAccel: 0.05,
  interestCoverage: 12, isProfitable: true, netCash: true, netDebtEbitda: 0.5,
};

test("assembler: not reported → marginTrend not applicable; short history or unknown → still missing", () => {
  for (const agentId of ["agent-1", "agent-2"]) {
    const na = assembleMandateInputs({ agentId, derived: { ...base, grossMarginReported: false } });
    assert.deepEqual(na.notApplicableMetrics, ["marginTrend"], agentId);
    // Reports the line, but the trend could not be computed (short or gappy): missing, counts against it.
    const gappy = assembleMandateInputs({ agentId, derived: { ...base, grossMarginReported: true } });
    assert.deepEqual(gappy.notApplicableMetrics, []);
    // Older bundle without the field: unchanged behaviour.
    assert.deepEqual(assembleMandateInputs({ agentId, derived: base }).notApplicableMetrics, []);
    // A trend that did bind is never not applicable.
    const bound = assembleMandateInputs({ agentId, derived: { ...base, grossMarginReported: false, grossMarginTrendYoY: 0.01 } });
    assert.deepEqual(bound.notApplicableMetrics, []);
  }
  const agent3 = assembleMandateInputs({ agentId: "agent-3", derived: { ...base, grossMarginReported: false }, history: {} });
  assert.deepEqual(agent3.notApplicableMetrics, ["marginTrend"]);
});

// Agent 1, absolute mode: margin (12) not applicable, 13F (6) + inst ownership (9) missing
// → 73 available of 88 applicable = 83% → clears the rule; 73 of 100 would not.
const evidence = {
  revBeat: { beatPct: 5 },
  revGrowth: { currentGrowthPct: 20, accelerationPoints: 5 },
  epsTrajectory: { epsGrowthPct: 20, accelerationPoints: 5 },
  estimateRevisions: { consensusChangePct: 5, positiveNegativeRatio: 2, positiveBreadthPct: 70 },
  balanceSheet: { isProfitable: true, isPreProfit: false, netCash: true, netDebtEbitda: 0, interestCoverage: 9 },
};
const score = (over = {}) => scoreMandateCandidate({
  agentId: "agent-1", metricVector: {}, peerDistributions: {}, absoluteEvidence: evidence,
  valuationEvidence: { value: 15 }, ...over,
});

test("scorer: not-applicable metric leaves the score and the applicable total (80% of 88)", () => {
  const na = score({ notApplicableMetrics: ["marginTrend"] });
  assert.equal(na.maxAvailable, 73);
  assert.equal(na.applicablePoints, 88);
  assert.equal(na.actionable, true);
  assert.equal(na.noTradeReason, null);
  assert.deepEqual(na.notApplicableMetrics, ["marginTrend"]);
  assert.deepEqual(na.missingMetrics, ["instOwnershipDir", "thirteenF"]);
  assert.equal(na.perMetric.marginTrend.missing, false);
  assert.equal(na.perMetric.marginTrend.notApplicable, true);

  // Without the flag: exactly the old behaviour (73 < 80, not actionable).
  const old = score();
  assert.equal(old.maxAvailable, 73);
  assert.equal(old.applicablePoints, 100);
  assert.equal(old.actionable, false);
  assert.equal(old.noTradeReason, "insufficient_available_points");
  assert.deepEqual(old.missingMetrics, ["marginTrend", "instOwnershipDir", "thirteenF"]);
  // The rescaled total is the same either way: N/A only changes the availability rule.
  assert.equal(na.total, old.total);
});

test("scorer: 80% of applicable still fails when too little of it has data", () => {
  const { balanceSheet, ...rest } = evidence;
  const na = score({ absoluteEvidence: rest, notApplicableMetrics: ["marginTrend"] });
  assert.equal(na.maxAvailable, 63); // 63/88 = 72%
  assert.equal(na.actionable, false);
  assert.equal(na.noTradeReason, "insufficient_available_points");
});

test("scorer: a metric that scored is never not applicable; a sector rule wins", () => {
  const scored = score({ absoluteEvidence: { ...evidence, marginTrend: { marginChangeBps: 200, documentedInvestmentExplanation: false } }, notApplicableMetrics: ["marginTrend"] });
  assert.deepEqual(scored.notApplicableMetrics, []);
  assert.equal(scored.perMetric.marginTrend.missing, false);
  assert.equal(scored.perMetric.marginTrend.notApplicable, undefined);

  const bank = score({ sector: "banks", notApplicableMetrics: ["marginTrend"] });
  assert.deepEqual(bank.notApplicableMetrics, []);
  assert.ok(bank.missingMetrics.includes("marginTrend"));
  assert.ok(bank.criticalMissingMetrics.includes("marginTrend"));
});

test("Pitch Lab stores the applicable points and not-applicable metrics (v2 block)", () => {
  const inputs = normalizeMandateInputs({
    metrics: { revGrowth: 0.2, epsTrajectory: 0.2, balanceSheet: 12 },
    derived: { ...base, grossMarginReported: false },
    consensus: null,
    peerDistributions: {},
    peerSetUsed: null,
  }, Date.parse("2026-12-01T00:00:00Z"), []);
  const block = computeMandateScore({ agentId: "agent-1", inputs });
  assert.equal(block.version, "pitch-lab.mandate-score.v2");
  assert.equal(inputs.version, "pitch-lab.mandate-inputs.v2");
  assert.deepEqual(block.notApplicableMetrics, ["marginTrend"]);
  assert.equal(block.applicablePoints, 88);
  assert.equal(block.perMetric.marginTrend.notApplicable, true);
  assert.equal(block.perMetric.marginTrend.missing, false);
  assert.ok(!block.missingMetrics.includes("marginTrend"));
});
