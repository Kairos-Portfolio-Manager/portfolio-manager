/**
 * Consensus-estimate snapshot extraction + derivations (mandate v3 Category A/B).
 *
 * Unblocks the two metrics that no other free source can supply and that the
 * ≥80-point actionability bar mathematically requires (see the point arithmetic in
 * docs/MANDATE-V2-INGESTION.md §7): `revBeat` (Category A) and `estimateRevisions`
 * (Category B). Together they are 22 of Agent 1's 100 points and 22 of Agent 2's;
 * no combination of the remaining unbound metrics reaches 80 without them.
 *
 * MANDATED SOURCE (Agent Four v3 §8 free-data contract): Yahoo's `earningsTrend`
 * quoteSummary module, fetched by the dedicated `fetchConsensusTrend()` in lib/yahoo.js.
 * It is deliberately NOT folded into `FUNDAMENTALS_MODULES`: Yahoo would carry it in the
 * same request for free, but this client keeps schema validation failing closed and
 * validation throws for the whole call, so one drift in `earningsTrend` would break the
 * entire fundamentals fetch. The isolated call costs one extra request per ticker on the
 * gated accumulation path only — never on the live scan. Free source, no paid API, and
 * zero LLM tokens either way.
 *
 * Pure, no I/O. NOT on the live money/scan path — consensus values are research
 * context only and can never upgrade an action downstream.
 *
 * HARD RULE (shared with lib/mandate-evidence.js): never fabricate a named input from
 * a wrong field to fill a rule slot. A quantity we cannot derive stays `null`, and
 * lib/mandate-score.js rescales it out rather than scoring it zero.
 *
 * PROVENANCE NOTE — two kinds of revision history:
 *   Yahoo supplies its OWN trailing revision fields (`epsTrend.30daysAgo`,
 *   `epsRevisions.upLast30days`, ...). Those are vendor-asserted backward-looking
 *   numbers, not values this system observed at the time. ADR 0003 (point-in-time
 *   research record) prefers locally-observed history. This module therefore captures
 *   BOTH: `vendorRevisions` (derivable from a single snapshot, available immediately)
 *   and the raw consensus vector needed to build locally-observed history over time.
 *   Which of the two may SCORE `estimateRevisions` is an open policy question — see
 *   Q-002/Q-004 in docs/RESEARCH-DECISION-REGISTER.md. Capturing both costs nothing
 *   extra and keeps that decision reversible without re-collecting data.
 *
 * Field shapes verified against the installed yahoo-finance2 v3 module interface
 * (`EarningsTrendTrend` / `EarningsEstimate` / `RevenueEstimate` / `EpsTrend` /
 * `EpsRevisions`), not guessed — MANDATE-V2-INGESTION explicitly warns against
 * guessing v3 field shapes.
 */

const finite = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);

/**
 * Derived ratios are rounded at this boundary so IEEE-754 representation noise
 * (0.2/2*100 → 10.000000000000009) cannot propagate into stored evidence and show up
 * later as a phantom score change. lib/score-delta.js classifies observation deltas
 * and Q-005 sets materiality thresholds off them; a "change" that is only float dust
 * would be indistinguishable from a real one.
 */
const PRECISION = 6;
const round = (n) => (n == null ? null : Number(n.toFixed(PRECISION)));

/** Periods Yahoo reports on `earningsTrend.trend[]`; we keep the two that mandates reference. */
export const CURRENT_QUARTER = "0q";
export const CURRENT_YEAR = "0y";
/**
 * Periods stored on every collection pass (one fetch returns all four). Only "0q" is scored
 * today; "+1q", "0y" and "+1y" build the next-12-month history the mandate's estimate-revision
 * definition needs (consensus plan phase 0.3). Readers ask for them explicitly.
 */
export const STORED_PERIODS = Object.freeze(["0q", "+1q", "0y", "+1y"]);

/**
 * Same-quarter matching windows (days) for each mandate horizon: the newest snapshot vs the one
 * closest to `targetDays` before it, no nearer than `minDays` and no further than `maxDays`.
 */
export const REVISION_WINDOWS = Object.freeze({
  d30: Object.freeze({ targetDays: 30, minDays: 25, maxDays: 40 }),
  d60: Object.freeze({ targetDays: 60, minDays: 50, maxDays: 75 }),
  d90: Object.freeze({ targetDays: 90, minDays: 80, maxDays: 110 }),
});

/** Fields a stored snapshot must carry for a later point-in-time comparison to be valid. */
export const SNAPSHOT_FIELDS = Object.freeze([
  "epsAvg",
  "epsAnalysts",
  "revenueAvg",
  "revenueAnalysts",
  "periodEndDate",
]);

function trendFor(earningsTrend, period) {
  const trend = earningsTrend?.trend;
  if (!Array.isArray(trend)) return null;
  return trend.find((t) => t?.period === period) ?? null;
}

function isoOrNull(value) {
  if (value == null) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/**
 * Extract the point-in-time consensus vector for one ticker from a fetchFundamentals
 * result. Returns null when the module is absent so callers can record explicit
 * unavailability instead of storing an empty row that looks like real coverage.
 *
 * @param {object} fundamentals as returned by lib/yahoo.js fetchFundamentals
 * @param {{ period?: string }} [options] which reported period to snapshot
 */
export function extractConsensusSnapshot(fundamentals, { period = CURRENT_QUARTER } = {}) {
  const earningsTrend = fundamentals?.raw?.earningsTrend;
  const entry = trendFor(earningsTrend, period);
  if (!entry) return null;

  const eps = entry.earningsEstimate ?? {};
  const revenue = entry.revenueEstimate ?? {};
  const epsAvg = finite(eps.avg);
  const revenueAvg = finite(revenue.avg);
  // A consensus row with neither estimate carries no information. Recording it would
  // inflate apparent coverage and, worse, could later be differenced against a real
  // snapshot as though it were an observation.
  if (epsAvg == null && revenueAvg == null) return null;

  return {
    period,
    periodEndDate: isoOrNull(entry.endDate),
    epsAvg,
    epsAnalysts: finite(eps.numberOfAnalysts),
    epsYearAgo: finite(eps.yearAgoEps),
    revenueAvg,
    revenueAnalysts: finite(revenue.numberOfAnalysts),
    revenueYearAgo: finite(revenue.yearAgoRevenue),
    // Vendor-asserted trailing history — retained verbatim for provenance, never
    // silently merged with locally-observed history.
    vendorEpsTrend: {
      current: finite(entry.epsTrend?.current),
      days7: finite(entry.epsTrend?.["7daysAgo"]),
      days30: finite(entry.epsTrend?.["30daysAgo"]),
      days60: finite(entry.epsTrend?.["60daysAgo"]),
      days90: finite(entry.epsTrend?.["90daysAgo"]),
    },
    vendorEpsRevisions: {
      up7: finite(entry.epsRevisions?.upLast7days),
      up30: finite(entry.epsRevisions?.upLast30days),
      down7: finite(entry.epsRevisions?.downLast7Days),
      down30: finite(entry.epsRevisions?.downLast30days),
    },
    methodology: earningsTrend?.defaultMethodology ?? null,
    source: "yahoo_earnings_trend",
  };
}

/** Build a stored snapshot row, stamped with a full zoned ISO retrieval instant. */
export function consensusSnapshotRow(fundamentals, { now = () => new Date(), period = CURRENT_QUARTER } = {}) {
  const snapshot = extractConsensusSnapshot(fundamentals, { period });
  if (!snapshot) return null;
  // A date-only stamp cannot establish point-in-time provenance (same rule as
  // lib/mandate-metrics.js peerMetricsRow).
  const retrievedAt = now().toISOString();
  return { ticker: fundamentals?.ticker ?? null, retrievedAt, ...snapshot };
}

/** Rows of all STORED_PERIODS from one fetch, sharing one retrieval instant. */
export function consensusSnapshotRows(fundamentals, { now = () => new Date() } = {}) {
  const at = now();
  return STORED_PERIODS.map((period) => consensusSnapshotRow(fundamentals, { now: () => at, period })).filter(Boolean);
}

/**
 * EPS consensus change for ONE fiscal quarter over about `targetDays`: the newest snapshot vs
 * the snapshot closest to targetDays before it with the SAME periodEndDate, within
 * [minDays, maxDays]. A quarter rollover therefore never passes for a revision, and a base
 * months older than the window is never used. Null when no such pair exists.
 */
export function sameQuarterChange(history = [], { targetDays, minDays, maxDays }) {
  const rows = history
    .filter((row) => Number.isFinite(Date.parse(row?.retrievedAt ?? "")) && finite(row?.epsAvg) != null)
    .sort((a, b) => Date.parse(a.retrievedAt) - Date.parse(b.retrievedAt));
  const newest = rows.at(-1);
  if (!newest) return null;
  const newestAt = Date.parse(newest.retrievedAt);
  const daysBefore = (row) => (newestAt - Date.parse(row.retrievedAt)) / 86_400_000;
  const candidates = rows.filter((row) => row !== newest
    && (row.periodEndDate ?? null) === (newest.periodEndDate ?? null)
    && daysBefore(row) >= minDays && daysBefore(row) <= maxDays);
  if (!candidates.length) return null;
  // Closest to the target; ties go to the more recent snapshot.
  const base = candidates.reduce((best, row) => (Math.abs(daysBefore(row) - targetDays) <= Math.abs(daysBefore(best) - targetDays) ? row : best));
  const changePct = consensusChangePct(base, newest, "epsAvg");
  return changePct == null ? null : { changePct, base, newest, days: daysBefore(base) };
}

/**
 * Percent change in consensus between two locally-observed snapshots.
 * Ordered oldest → newest by the CALLER; this returns null rather than guessing
 * when either side is missing or the base is zero.
 */
export function consensusChangePct(previous, current, field = "epsAvg") {
  const from = finite(previous?.[field]);
  const to = finite(current?.[field]);
  if (from == null || to == null || from === 0) return null;
  return round(((to - from) / Math.abs(from)) * 100);
}

/**
 * Breadth of positive revisions, as a 0–1 fraction of analysts moving up.
 * `window` selects the vendor revision window ("30" default, or "7").
 * Returns null when no analyst moved either way — zero activity is not zero breadth.
 */
export function positiveRevisionBreadth(snapshot, { window = "30" } = {}) {
  const up = finite(snapshot?.vendorEpsRevisions?.[`up${window}`]);
  const down = finite(snapshot?.vendorEpsRevisions?.[`down${window}`]);
  if (up == null && down == null) return null;
  const ups = up ?? 0;
  const downs = down ?? 0;
  const total = ups + downs;
  if (total <= 0) return null;
  return round(ups / total);
}

/**
 * Revenue beat percent: EDGAR-reported ACTUAL revenue vs the consensus captured
 * BEFORE the report. `snapshot` must pre-date the filing — the caller is responsible
 * for selecting it; scoring a beat against a post-report snapshot is leakage, which is
 * exactly what Phase 3's leakage-resistant validation exists to catch.
 *
 * @param {number} actualRevenue EDGAR actual for the period
 * @param {object} snapshot a consensus snapshot retrieved before the report date
 */
export function revenueBeatPct(actualRevenue, snapshot) {
  const actual = finite(actualRevenue);
  const estimate = finite(snapshot?.revenueAvg);
  if (actual == null || estimate == null || estimate === 0) return null;
  return round(((actual - estimate) / Math.abs(estimate)) * 100);
}

/**
 * A vendor's fiscal-period end and EDGAR's reported period end for the SAME quarter
 * can differ by a few days (52/53-week retail calendars, month-end conventions).
 * Quarters are ~91 days apart, so this window admits the calendar skew without ever
 * being able to reach the adjacent quarter.
 */
export const PERIOD_MATCH_TOLERANCE_DAYS = 20;

/**
 * Pair a reported EDGAR quarter with the consensus this system observed BEFORE that
 * quarter was filed — the point-in-time selection `revenueBeatPct` documents as the
 * caller's responsibility, done once here so no caller has to re-derive it.
 *
 * Two rules make the pairing leakage-free, and both are the whole point of the
 * function:
 *   1. `retrievedAt < filed` — a snapshot taken after the report already contains the
 *      answer. Differencing against it would manufacture a ~0% beat for every name and
 *      look like excellent coverage while measuring nothing.
 *   2. the LATEST qualifying snapshot wins — the consensus a beat is judged against is
 *      the one standing immediately before the print, not a stale one from months back.
 *
 * Walks quarters newest-first and returns the first quarter that has a qualifying
 * pre-report snapshot, so one uncovered recent quarter does not discard older usable
 * evidence. Returns nulls (never a guess) when nothing pairs.
 *
 * @param {{ history?: object[], revenueQuarters?: object[], asOf?: string|null }} input
 *   `history` oldest → newest observed snapshots; `revenueQuarters` EDGAR quarterly
 *   revenue rows `{ end, val, filed }` oldest → newest.
 */
export function selectRevenueBeatPair({ history = [], revenueQuarters = [], asOf = null } = {}) {
  const cutoff = asOf == null ? null : Date.parse(asOf);
  const toleranceMs = PERIOD_MATCH_TOLERANCE_DAYS * 86_400_000;
  const usableQuarters = revenueQuarters
    .filter((quarter) => finite(quarter?.val) != null && quarter?.end && quarter?.filed)
    .filter((quarter) => cutoff == null || Date.parse(quarter.filed) <= cutoff)
    .sort((a, b) => Date.parse(b.end) - Date.parse(a.end));

  for (const quarter of usableQuarters) {
    const periodEnd = Date.parse(quarter.end);
    const filed = Date.parse(quarter.filed);
    if (!Number.isFinite(periodEnd) || !Number.isFinite(filed)) continue;
    const candidates = history.filter((snapshot) => {
      const snapshotEnd = Date.parse(snapshot?.periodEndDate ?? "");
      const retrieved = Date.parse(snapshot?.retrievedAt ?? "");
      if (!Number.isFinite(snapshotEnd) || !Number.isFinite(retrieved)) return false;
      if (finite(snapshot?.revenueAvg) == null) return false;
      return Math.abs(snapshotEnd - periodEnd) <= toleranceMs && retrieved < filed;
    });
    if (!candidates.length) continue;
    const snapshot = candidates.reduce((latest, row) =>
      Date.parse(row.retrievedAt) > Date.parse(latest.retrievedAt) ? row : latest);
    return { snapshot, actualRevenue: quarter.val, periodEnd: quarter.end, filedAt: quarter.filed };
  }
  return { snapshot: null, actualRevenue: null, periodEnd: null, filedAt: null };
}

/**
 * Assemble the named absolute-threshold inputs that lib/mandate-score.js consumes for
 * `revBeat` and `estimateRevisions` (config/scoring/mandate-v2.js
 * §ABSOLUTE_TABLE_REQUIREMENTS). Any input we cannot derive stays null and is recorded
 * as a reason, so the scorer rescales it out rather than scoring it zero.
 *
 * `history` is the locally-observed snapshot list for this ticker, oldest → newest.
 * The mandate's activation gate for estimate revisions is ≥3 snapshots spanning ≥30
 * days; below that this reports `insufficient_history` exactly as §5 requires. Past the
 * gate, each horizon is a same-quarter comparison (sameQuarterChange); reasons when it does
 * not score: `no_eps_estimates` (no analyst EPS coverage), `no_same_quarter_pair` (quarter
 * rolled over recently), `no_revision_signal` (neither a change nor revision counts).
 */
export function assembleConsensusEvidence({
  snapshot,
  history = [],
  actualRevenue = null,
  minSnapshots = 3,
  minSpanDays = 30,
} = {}) {
  const evidence = {};
  const reasons = {};
  const bound = [];

  const beatPct = revenueBeatPct(actualRevenue, snapshot);
  if (beatPct == null) {
    reasons.revBeat = actualRevenue == null ? "no_edgar_actual_for_period" : "no_revenue_consensus";
  } else {
    evidence.revBeat = { beatPct };
    bound.push("revBeat");
  }

  // This-quarter rows only (older rows carry no period and are all "0q").
  const ordered = history
    .filter((row) => row?.retrievedAt && (row.period ?? CURRENT_QUARTER) === CURRENT_QUARTER)
    .sort((a, b) => Date.parse(a.retrievedAt) - Date.parse(b.retrievedAt));
  const oldest = ordered[0];
  const newest = ordered[ordered.length - 1];
  const spanDays =
    oldest && newest ? (Date.parse(newest.retrievedAt) - Date.parse(oldest.retrievedAt)) / 86_400_000 : 0;

  if (ordered.length < minSnapshots || spanDays < minSpanDays) {
    reasons.estimateRevisions = "insufficient_history";
    return { evidence, reasons, boundMetrics: bound, estimateRevisionStatus: "insufficient_history" };
  }

  const breadth = positiveRevisionBreadth(newest);
  // No EPS estimate anywhere in the history and no analyst revision counts: the company has
  // little or no analyst coverage. Not the same thing as a consensus that did not move.
  if (!ordered.some((row) => finite(row?.epsAvg) != null) && breadth == null) {
    reasons.estimateRevisions = "no_eps_estimates";
    return { evidence, reasons, boundMetrics: bound, estimateRevisionStatus: "no_eps_estimates" };
  }

  // Consensus plan phase 0 (2026-12-09): each horizon compares the SAME fiscal quarter over
  // that horizon, never the oldest stored snapshot (up to 240 days back, possibly another
  // quarter). Agent 1 reads 30 days, Agent 2 sixty, Agent 3 ninety.
  const d30 = sameQuarterChange(ordered, REVISION_WINDOWS.d30);
  const d60 = sameQuarterChange(ordered, REVISION_WINDOWS.d60);
  const d90 = sameQuarterChange(ordered, REVISION_WINDOWS.d90);
  const changePct = d30?.changePct ?? null;
  if (changePct == null && d60 == null && d90 == null) {
    // History is long enough, but no snapshot of the current quarter sits 25-40 (or 50-75,
    // 80-110) days before the newest one: usually the quarter rolled over recently.
    reasons.estimateRevisions = breadth == null ? "no_revision_signal" : "no_same_quarter_pair";
    return { evidence, reasons, boundMetrics: bound, estimateRevisionStatus: reasons.estimateRevisions };
  }

  // The rule tables in config/scoring/absolute-thresholds.js read SPECIFIC field names,
  // and lib/absolute-rules.js reports the whole metric `missing` the moment a rule hits an
  // absent input. Emitting only `consensusChangePct` + `positiveRevisionBreadth` therefore
  // left estimateRevisions permanently unscored for every agent: Agent 1's top band reads
  // `positiveNegativeRatio`, and all three read `positiveBreadthPct`. The derived values
  // below bind those names from the same observed data.
  const up30 = finite(newest?.vendorEpsRevisions?.up30) ?? 0;
  const down30 = finite(newest?.vendorEpsRevisions?.down30) ?? 0;
  // Mirrors the interestCoverage sentinel in lib/edgar-metrics.js: upward revisions with
  // no downward ones is an unbounded ratio, recorded as a large finite value rather than
  // Infinity so it survives JSON round-tripping.
  const positiveNegativeRatio = up30 + down30 === 0 ? null : down30 === 0 ? 999 : round(up30 / down30);

  const ninetyDayChangePct = d90?.changePct ?? null;
  const sixtyDayChangePct = d60?.changePct ?? null;

  // A reversal is the most recent 30 days contradicting the longer move: revisions rising over
  // 60-90 days but falling in the last 30 is not a positive trend.
  const longer = ninetyDayChangePct ?? sixtyDayChangePct;
  const net30dReversal = longer == null || changePct == null
    ? null
    : (longer > 0 && changePct < 0) || (longer < 0 && changePct > 0);

  evidence.estimateRevisions = {
    consensusChangePct: changePct,
    ...(ninetyDayChangePct == null ? {} : { consensusChangePct90d: ninetyDayChangePct }),
    ...(sixtyDayChangePct == null ? {} : { consensusChangePct60d: sixtyDayChangePct }),
    positiveRevisionBreadth: breadth,
    ...(breadth == null ? {} : { positiveBreadthPct: round(breadth * 100) }),
    ...(positiveNegativeRatio == null ? {} : { positiveNegativeRatio }),
    ...(net30dReversal == null ? {} : { net30dReversal }),
    observedSnapshots: ordered.length,
    observedSpanDays: Math.round(spanDays),
    ...(d30 ? { comparedDays: Math.round(d30.days), comparedPeriodEnd: d30.newest.periodEndDate ?? null } : {}),
  };
  bound.push("estimateRevisions");
  return { evidence, reasons, boundMetrics: bound, estimateRevisionStatus: "active" };
}
