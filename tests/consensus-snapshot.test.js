import { test } from "node:test";
import assert from "node:assert/strict";
import {
  extractConsensusSnapshot,
  consensusSnapshotRow,
  consensusChangePct,
  positiveRevisionBreadth,
  revenueBeatPct,
  assembleConsensusEvidence,
  CURRENT_QUARTER,
} from "../lib/consensus-snapshot.js";

/**
 * Fixture shaped to the installed yahoo-finance2 v3 `EarningsTrendTrend` interface
 * (earningsEstimate / revenueEstimate / epsTrend / epsRevisions).
 */
function fundamentals({ trend, ...top } = {}) {
  return {
    ticker: "AAA",
    raw: {
      earningsTrend: {
        defaultMethodology: "nongaap",
        trend: trend ?? [
          {
            period: "0q",
            endDate: new Date("2026-09-30T00:00:00Z"),
            earningsEstimate: { avg: 2.5, low: 2.1, high: 2.9, yearAgoEps: 2.0, numberOfAnalysts: 30 },
            revenueEstimate: { avg: 1_000_000, low: 950_000, high: 1_100_000, yearAgoRevenue: 850_000, numberOfAnalysts: 28 },
            epsTrend: { current: 2.5, "7daysAgo": 2.48, "30daysAgo": 2.4, "60daysAgo": 2.35, "90daysAgo": 2.3 },
            epsRevisions: { upLast7days: 3, upLast30days: 8, downLast7Days: 1, downLast30days: 2 },
          },
        ],
      },
    },
    ...top,
  };
}

function snapshotAt(iso, overrides = {}) {
  return { retrievedAt: iso, epsAvg: 2.0, revenueAvg: 1_000_000, vendorEpsRevisions: {}, ...overrides };
}

test("extractConsensusSnapshot pulls the verified v3 fields for the current quarter", () => {
  const snap = extractConsensusSnapshot(fundamentals());
  assert.equal(snap.period, CURRENT_QUARTER);
  assert.equal(snap.epsAvg, 2.5);
  assert.equal(snap.epsAnalysts, 30);
  assert.equal(snap.revenueAvg, 1_000_000);
  assert.equal(snap.revenueYearAgo, 850_000);
  assert.equal(snap.periodEndDate, "2026-09-30T00:00:00.000Z");
  assert.equal(snap.vendorEpsTrend.days30, 2.4);
  assert.equal(snap.vendorEpsRevisions.up30, 8);
  assert.equal(snap.source, "yahoo_earnings_trend");
});

test("extractConsensusSnapshot returns null when the module is absent", () => {
  assert.equal(extractConsensusSnapshot({ ticker: "AAA", raw: {} }), null);
  assert.equal(extractConsensusSnapshot(null), null);
});

test("a row carrying neither estimate is not recorded as coverage", () => {
  const empty = fundamentals({
    trend: [{ period: "0q", earningsEstimate: { avg: null }, revenueEstimate: { avg: null } }],
  });
  assert.equal(extractConsensusSnapshot(empty), null);
});

test("consensusSnapshotRow stamps a full zoned ISO instant, never a date-only string", () => {
  const row = consensusSnapshotRow(fundamentals(), { now: () => new Date("2026-08-01T13:45:06.123Z") });
  assert.equal(row.ticker, "AAA");
  assert.equal(row.retrievedAt, "2026-08-01T13:45:06.123Z");
  assert.match(row.retrievedAt, /^\d{4}-\d{2}-\d{2}T.+(?:Z|[+-]\d{2}:\d{2})$/);
});

test("consensusChangePct measures locally-observed drift and refuses a zero base", () => {
  assert.equal(consensusChangePct({ epsAvg: 2.0 }, { epsAvg: 2.2 }), 10);
  assert.equal(consensusChangePct({ epsAvg: -2.0 }, { epsAvg: -1.0 }), 50); // magnitude base
  assert.equal(consensusChangePct({ epsAvg: 0 }, { epsAvg: 1 }), null);
  assert.equal(consensusChangePct({ epsAvg: 2.0 }, {}), null);
});

test("positiveRevisionBreadth is a 0-1 fraction; no activity is null, not zero", () => {
  const snap = extractConsensusSnapshot(fundamentals());
  assert.equal(positiveRevisionBreadth(snap), 0.8); // 8 up / (8 up + 2 down)
  assert.equal(positiveRevisionBreadth(snap, { window: "7" }), 0.75); // 3 / (3 + 1)
  assert.equal(positiveRevisionBreadth({ vendorEpsRevisions: { up30: 0, down30: 0 } }), null);
  assert.equal(positiveRevisionBreadth({ vendorEpsRevisions: {} }), null);
});

test("revenueBeatPct compares an EDGAR actual against a pre-report consensus", () => {
  const snap = extractConsensusSnapshot(fundamentals());
  assert.equal(revenueBeatPct(1_100_000, snap), 10);
  assert.equal(revenueBeatPct(900_000, snap), -10);
  assert.equal(revenueBeatPct(null, snap), null);
  assert.equal(revenueBeatPct(1_100_000, { revenueAvg: null }), null);
});

test("estimateRevisions stays insufficient_history below the mandate activation gate", () => {
  const snap = extractConsensusSnapshot(fundamentals());
  // Two snapshots spanning 40 days: enough span, too few observations.
  const result = assembleConsensusEvidence({
    snapshot: snap,
    history: [snapshotAt("2026-06-01T00:00:00Z"), snapshotAt("2026-07-11T00:00:00Z")],
  });
  assert.equal(result.estimateRevisionStatus, "insufficient_history");
  assert.equal(result.evidence.estimateRevisions, undefined);
  assert.equal(result.reasons.estimateRevisions, "insufficient_history");
});

test("three snapshots spanning under 30 days also fail the activation gate", () => {
  const result = assembleConsensusEvidence({
    snapshot: extractConsensusSnapshot(fundamentals()),
    history: [
      snapshotAt("2026-07-01T00:00:00Z"),
      snapshotAt("2026-07-08T00:00:00Z"),
      snapshotAt("2026-07-15T00:00:00Z"),
    ],
  });
  assert.equal(result.estimateRevisionStatus, "insufficient_history");
});

test("estimateRevisions activates once >=3 snapshots span >=30 days", () => {
  const newest = snapshotAt("2026-07-31T00:00:00Z", {
    epsAvg: 2.2,
    vendorEpsRevisions: { up30: 8, down30: 2 },
  });
  const result = assembleConsensusEvidence({
    snapshot: extractConsensusSnapshot(fundamentals()),
    history: [snapshotAt("2026-06-25T00:00:00Z"), snapshotAt("2026-07-10T00:00:00Z"), newest],
    actualRevenue: 1_100_000,
  });
  assert.equal(result.estimateRevisionStatus, "active");
  assert.equal(result.evidence.estimateRevisions.consensusChangePct, 10);
  assert.equal(result.evidence.estimateRevisions.positiveRevisionBreadth, 0.8);
  assert.equal(result.evidence.estimateRevisions.observedSnapshots, 3);
  assert.equal(result.evidence.estimateRevisions.observedSpanDays, 36);
  assert.deepEqual(result.boundMetrics.sort(), ["estimateRevisions", "revBeat"]);
});

test("revBeat records an explicit reason rather than a zero when the actual is absent", () => {
  const result = assembleConsensusEvidence({ snapshot: extractConsensusSnapshot(fundamentals()) });
  assert.equal(result.evidence.revBeat, undefined);
  assert.equal(result.reasons.revBeat, "no_edgar_actual_for_period");
  assert.ok(!result.boundMetrics.includes("revBeat"));
});

// ─── Consensus plan phase 0 (2026-12-09): same quarter, mandate horizons ────

import { REVISION_WINDOWS, STORED_PERIODS, consensusSnapshotRows, sameQuarterChange } from "../lib/consensus-snapshot.js";

const Q3 = "2026-09-30T00:00:00.000Z";
const Q4 = "2026-12-31T00:00:00.000Z";
const at = (iso, epsAvg, periodEndDate = Q3, extra = {}) => snapshotAt(iso, { epsAvg, periodEndDate, vendorEpsRevisions: { up30: 6, down30: 2 }, ...extra });

test("a quarter rollover is never a revision", () => {
  // Q3's estimate 2.0 then Q4's estimate 3.0, 31 days apart: two different quarters.
  const history = [at("2026-08-01T00:00:00Z", 2.0), at("2026-09-15T00:00:00Z", 2.0), at("2026-10-16T00:00:00Z", 3.0, Q4)];
  assert.equal(sameQuarterChange(history, REVISION_WINDOWS.d30), null);
  const result = assembleConsensusEvidence({ history });
  assert.equal(result.evidence.estimateRevisions, undefined);
  assert.equal(result.reasons.estimateRevisions, "no_same_quarter_pair");
});

test("the base is the same-quarter snapshot nearest 30 days back, never the oldest one", () => {
  const history = [
    at("2026-02-01T00:00:00Z", 1.0), // ~240 days back: would read +120% under the old rule
    at("2026-08-30T00:00:00Z", 2.0),
    at("2026-09-02T00:00:00Z", 2.1),
    at("2026-10-01T00:00:00Z", 2.2),
  ];
  const change = sameQuarterChange(history, REVISION_WINDOWS.d30);
  assert.equal(change.base.retrievedAt, "2026-09-02T00:00:00Z");
  const result = assembleConsensusEvidence({ history });
  assert.equal(result.evidence.estimateRevisions.consensusChangePct, 4.761905);
  assert.equal(result.evidence.estimateRevisions.comparedDays, 29);
  assert.equal(result.evidence.estimateRevisions.comparedPeriodEnd, Q3);
});

test("two same-quarter snapshots 31 days apart give the mandate's 30-day change exactly", () => {
  const history = [at("2026-07-01T00:00:00Z", 2.0), at("2026-08-01T00:00:00Z", 2.0), at("2026-09-01T00:00:00Z", 2.1)];
  const evidence = assembleConsensusEvidence({ history }).evidence.estimateRevisions;
  assert.equal(evidence.consensusChangePct, 5); // +5%: Agent 1's full band with the ratio 3 (6 up / 2 down)
  assert.equal(evidence.positiveNegativeRatio, 3);
  assert.equal(evidence.consensusChangePct60d, 5, "2.0 on Jul 1 -> 2.1 on Sep 1, 62 days, same quarter");
  assert.equal(evidence.consensusChangePct90d, undefined, "no same-quarter pair 80-110 days apart");
});

test("a 30-day dip against a rising 60 days is a reversal", () => {
  const history = [at("2026-07-01T00:00:00Z", 2.0), at("2026-08-01T00:00:00Z", 2.4), at("2026-09-01T00:00:00Z", 2.3)];
  const evidence = assembleConsensusEvidence({ history }).evidence.estimateRevisions;
  assert.ok(evidence.consensusChangePct < 0 && evidence.consensusChangePct60d > 0);
  assert.equal(evidence.net30dReversal, true);
});

test("no analyst EPS estimates is its own reason, not 'no revision signal'", () => {
  const noEps = (iso) => snapshotAt(iso, { epsAvg: null, periodEndDate: Q3, vendorEpsRevisions: {} });
  const result = assembleConsensusEvidence({ history: [noEps("2026-07-01T00:00:00Z"), noEps("2026-07-20T00:00:00Z"), noEps("2026-08-05T00:00:00Z")] });
  assert.equal(result.reasons.estimateRevisions, "no_eps_estimates");
  assert.equal(result.estimateRevisionStatus, "no_eps_estimates");
});

test("rows of other periods in the history are ignored by the this-quarter calculation", () => {
  const year = (iso, eps) => at(iso, eps, "2026-12-31T00:00:00.000Z", { period: "0y" });
  const history = [at("2026-07-01T00:00:00Z", 2.0), year("2026-07-01T00:00:00Z", 8.0), at("2026-08-01T00:00:00Z", 2.0), year("2026-08-01T00:00:00Z", 9.0), at("2026-09-01T00:00:00Z", 2.1)];
  const evidence = assembleConsensusEvidence({ history }).evidence.estimateRevisions;
  assert.equal(evidence.consensusChangePct, 5);
  assert.equal(evidence.observedSnapshots, 3);
});

test("one fetch stores this quarter, next quarter, this year and next year at one instant", () => {
  const trend = ["0q", "+1q", "0y", "+1y"].map((period, i) => ({ period, endDate: new Date(Date.UTC(2026, 8 + i * 3, 30)), earningsEstimate: { avg: 2 + i, numberOfAnalysts: 10 }, revenueEstimate: { avg: 1000 + i } }));
  const rows = consensusSnapshotRows(fundamentals({ trend }), { now: (() => { let n = 0; return () => new Date(Date.UTC(2026, 11, 9, 12, 0, n++)); })() });
  assert.deepEqual(rows.map((r) => r.period), [...STORED_PERIODS]);
  assert.equal(new Set(rows.map((r) => r.retrievedAt)).size, 1);
  // A period Yahoo did not return is simply absent.
  assert.deepEqual(consensusSnapshotRows(fundamentals()).map((r) => r.period), ["0q"]);
});
