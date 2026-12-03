/**
 * Pitch Lab analysis — "how influential was conviction (and each metric) in
 * driving success?", over several time periods, with honest uncertainty.
 *
 * Pure: takes stored pitches + matured outcomes, returns a JSON-serializable
 * report (REPORT_SCHEMA_VERSION) that the website renders as-is.
 *
 * For every period × horizon it reports:
 *   conviction  — Spearman rank correlation with excess return (+ cluster
 *                 bootstrap 95% CI), the excess return per conviction point
 *                 (clustered-SE regression, p-value, 95% CI), and a per-level
 *                 table (mean/median excess return, hit rate + Wilson CI).
 *   metrics     — the same correlation for every feature in the catalog,
 *                 with the slope per one standard deviation (so metrics are
 *                 comparable), coverage, the missing-vs-present gap, and
 *                 Benjamini–Hochberg q-values across the metric family.
 *   peerMetrics — the same, for each mandate metric's percentile rank among industry
 *                 peers at pitch time (only pitches where it was `ranked`).
 *   mandateScore — the same, for the pitch's Mandate Score /10 (score-breakdown.js),
 *                 tested as its own family so it never shifts the metric q-values.
 * Conviction is analysed on ONE scale at a time: `conviction` covers pitches rated
 * 1-10 (pitch v3+); `convictionLegacy` covers the older 1-5 pitches, which are
 * never rescaled or mixed in.
 * A relationship can come out negative — that is a finding, not an error.
 *
 * The report also carries `weeklyMatrix` (weekly-matrix.js): the nine mandate metrics
 * week by week, with a consistency score and the top-vs-bottom spread. Additive field.
 */
import { wilsonInterval } from "../../backtest/metrics.js";
import { FEATURE_CATALOG, MISSING_REASONS, TRACKED_FEATURES } from "./features.js";
import { TRACKED_METRICS } from "../../config/scoring/mandate-v2.js";
import { PEER_RANK_METRIC_IDS, PEER_RANK_STATUSES } from "./peer-rank.js";
import { CONVICTION_MIN, CONVICTION_RUBRIC, CONVICTION_SCALE, LEGACY_CONVICTION_RUBRIC, LEGACY_CONVICTION_SCALE, convictionScaleOf } from "./pitch.js";
import { SCORE_SCALE, scoreBreakdownFor } from "./score-breakdown.js";
import { mandateTotalFor } from "./mandate-score.js";
import { GRADING_VERSION } from "./grading.js";
import { buildWeeklyMatrix, isoWeekKey } from "./weekly-matrix.js";
import { buildVendorRevisionShadow } from "./vendor-revisions.js";
import {
  benjaminiHochberg, clusterBootstrapInterval, clusteredSlope, mean, median, round, spearman, variance,
} from "./stats.js";

export const REPORT_SCHEMA_VERSION = "pitch-lab.report.v3"; // v2: peerMetrics per horizon + dataCoverage; v3: conviction per scale (1-10 / legacy 1-5), mandateScore family, horizon clusters

const RUBRICS = Object.freeze({ [CONVICTION_SCALE]: CONVICTION_RUBRIC, [LEGACY_CONVICTION_SCALE]: LEGACY_CONVICTION_RUBRIC });

export const DEFAULT_ANALYSIS_OPTIONS = Object.freeze({
  minSample: 30, // below this many graded pitches a verdict is "insufficient_data"
  minClusters: 8, // ...or below this many independent weeks
  alpha: 0.05, // conviction significance level
  fdr: 0.10, // metric false-discovery rate (Benjamini–Hochberg)
  clusterBy: "week", // "week" (ISO week of entry) or "day" (entry session)
  bootstrapIterations: 1000,
  seed: 20260929,
});

const DAY_MS = 86_400_000;

export { isoWeekKey };

function clusterKey(outcome, clusterBy) {
  return clusterBy === "day" ? outcome.entryDate : isoWeekKey(outcome.entryDate);
}

/**
 * Default reporting periods: all time, trailing 30/90/180 days, and each
 * calendar month that has pitches. Periods select pitches by pitchedAt.
 */
export function defaultPeriods(pitches, now = new Date()) {
  const nowMs = new Date(now).getTime();
  const periods = [
    { id: "all", label: "All time", from: null, to: null },
    { id: "trailing-30d", label: "Last 30 days", from: new Date(nowMs - 30 * DAY_MS).toISOString(), to: null },
    { id: "trailing-90d", label: "Last 90 days", from: new Date(nowMs - 90 * DAY_MS).toISOString(), to: null },
    { id: "trailing-180d", label: "Last 180 days", from: new Date(nowMs - 180 * DAY_MS).toISOString(), to: null },
  ];
  const months = [...new Set(pitches.map((p) => p.pitchedAt.slice(0, 7)))].sort();
  for (const month of months) {
    const [y, m] = month.split("-").map(Number);
    periods.push({
      id: `month-${month}`,
      label: month,
      from: new Date(Date.UTC(y, m - 1, 1)).toISOString(),
      to: new Date(Date.UTC(y, m, 1)).toISOString(),
    });
  }
  return periods;
}

function inPeriod(pitch, period) {
  const t = Date.parse(pitch.pitchedAt);
  if (period.from && t < Date.parse(period.from)) return false;
  if (period.to && t >= Date.parse(period.to)) return false;
  return true;
}

function verdictFor({ n, clusters, estimate, ci, significant, options, subject }) {
  if (n < options.minSample || clusters < options.minClusters) {
    return {
      label: "insufficient_data",
      summary: `Only ${n} graded pitch${n === 1 ? "" : "es"} across ${clusters} independent week${clusters === 1 ? "" : "s"} — need at least ${options.minSample} and ${options.minClusters} before drawing a conclusion.`,
    };
  }
  const ciAgrees = ci && Number.isFinite(ci[0]) && Number.isFinite(ci[1]) && (ci[0] > 0 || ci[1] < 0);
  if (significant && ciAgrees) {
    const positive = estimate > 0;
    return {
      label: positive ? "positive" : "negative",
      summary: positive
        ? `Higher ${subject} has gone with better results vs the benchmark, and the effect is larger than chance would explain.`
        : `Higher ${subject} has gone with WORSE results vs the benchmark, and the effect is larger than chance would explain.`,
    };
  }
  return { label: "inconclusive", summary: `No relationship between ${subject} and results that is distinguishable from chance yet.` };
}

function correlationBlock(xs, ys, clusters, options, seed) {
  const rho = spearman(xs, ys);
  // Below the minimum sample the verdict is "insufficient_data" regardless, so
  // skip the (expensive) bootstrap rather than print an interval nobody should read.
  const enough = xs.length >= options.minSample && new Set(clusters).size >= options.minClusters;
  const ci = rho == null || !enough ? null : clusterBootstrapInterval(xs, ys, clusters, spearman, { iterations: options.bootstrapIterations, seed });
  return { rho: round(rho, 4), ci95: ci && ci.lower != null ? [round(ci.lower, 4), round(ci.upper, 4)] : null };
}

function analyzeConviction(allRows, options, scale = CONVICTION_SCALE) {
  const rows = allRows.filter((r) => convictionScaleOf(r.pitch) === scale);
  const xs = rows.map((r) => r.pitch.conviction);
  const ys = rows.map((r) => r.outcome.excessReturn);
  const clusters = rows.map((r) => r.cluster);
  const nClusters = new Set(clusters).size;
  const correlation = correlationBlock(xs, ys, clusters, options, options.seed);
  const reg = clusteredSlope(xs, ys, clusters);
  const buckets = [];
  for (let level = CONVICTION_MIN; level <= scale; level += 1) {
    const bucket = rows.filter((r) => r.pitch.conviction === level).map((r) => r.outcome.excessReturn);
    const hits = bucket.filter((y) => y > 0).length;
    const ci = bucket.length ? wilsonInterval(hits, bucket.length) : null;
    buckets.push({
      conviction: level,
      meaning: RUBRICS[scale][level],
      n: bucket.length,
      meanExcessReturn: round(mean(bucket)),
      medianExcessReturn: round(median(bucket)),
      hitRate: bucket.length ? round(hits / bucket.length, 4) : null,
      hitRateCi95: ci ? [ci.lower, ci.upper] : null,
    });
  }
  const slopeCi = reg?.ci95 ? [round(reg.ci95[0]), round(reg.ci95[1])] : null;
  return {
    scale,
    n: rows.length,
    clusters: nClusters,
    spearman: correlation,
    excessReturnPerPoint: {
      estimate: round(reg?.slope),
      se: round(reg?.se),
      ci95: slopeCi,
      pValue: round(reg?.p, 6),
      df: reg?.df ?? null,
    },
    buckets,
    verdict: verdictFor({
      n: rows.length,
      clusters: nClusters,
      estimate: reg?.slope,
      ci: correlation.ci95,
      significant: reg?.p != null && reg.p < options.alpha,
      options,
      subject: "conviction",
    }),
  };
}

/**
 * The metric families the analysis tests. Each family is corrected for multiple
 * testing on its own (Benjamini–Hochberg), so adding one never changes another's q-values.
 *   raw   — the stored metric value itself
 *   peer  — the metric's percentile rank among industry peers (only where status === "ranked")
 */
const RAW_FAMILY = Object.freeze({
  catalog: FEATURE_CATALOG,
  entry: (pitch, id) => pitch.features[id],
  seedOffset: 1,
});
const PEER_FAMILY = Object.freeze({
  catalog: Object.freeze(
    FEATURE_CATALOG.filter((f) => PEER_RANK_METRIC_IDS.includes(f.id)).map((f) => Object.freeze({ id: f.id, label: `${f.label} — rank vs industry peers`, group: "peer_rank" })),
  ),
  entry: (pitch, id) => {
    const rank = pitch.peers?.ranks?.[id];
    return rank?.status === "ranked" ? { value: rank.percentile, missing: false } : { value: null, missing: true };
  },
  seedOffset: 101,
});

/**
 * The points-share family: for each mandate metric, the share of its own mandate points the
 * live scorer awarded (pitches with a 0-100 mandateScore only). It is what lets a metric with
 * no industry-peer rank (scored on fixed bands) be tested at all; the weekly matrix reads
 * those metrics on this basis. Its own family, so it never shifts another family's q-values.
 */
const SHARE_FAMILY = Object.freeze({
  catalog: Object.freeze(
    FEATURE_CATALOG.filter((f) => PEER_RANK_METRIC_IDS.includes(f.id)).map((f) => Object.freeze({ id: f.id, label: `${f.label} — share of mandate points`, group: "points_share" })),
  ),
  entry: (pitch, id) => {
    const entry = pitch.mandateScore?.status === "scored" ? pitch.mandateScore.perMetric?.[id] : null;
    return entry && !entry.missing && Number.isFinite(entry.points) && entry.maxPoints > 0
      ? { value: entry.points / entry.maxPoints, missing: false }
      : { value: null, missing: true };
  },
  seedOffset: 401,
});

/**
 * Tracked 0-weight metrics (config TRACKED_METRICS, category E), as two families of their own
 * so they never shift the mandate metrics' q-values: their raw recorded values (sign-flipped when
 * lower is assumed better), and, for operating margin and FCF yield, their industry-peer percentile.
 */
const TRACKED_SPECS = TRACKED_METRICS["agent-1"]?.E?.metrics ?? {};
const trackedLabel = (spec, id) => (FEATURE_CATALOG.find((f) => f.id === spec.feature)?.label ?? TRACKED_FEATURES.find((f) => f.id === spec.feature)?.label ?? id);
const TRACKED_RAW_FAMILY = Object.freeze({
  catalog: Object.freeze(Object.entries(TRACKED_SPECS).map(([id, spec]) => Object.freeze({ id, label: trackedLabel(spec, id), group: "tracked_raw" }))),
  entry: (pitch, id) => {
    const spec = TRACKED_SPECS[id];
    const value = pitch.features?.[spec.feature]?.value;
    return typeof value === "number" && Number.isFinite(value) ? { value: spec.higherIsBetter === false ? -value : value, missing: false } : { value: null, missing: true };
  },
  seedOffset: 501,
});
const TRACKED_PEER_FAMILY = Object.freeze({
  catalog: Object.freeze(Object.entries(TRACKED_SPECS).filter(([, spec]) => spec.peerFeature).map(([id, spec]) => Object.freeze({ id, label: `${trackedLabel(spec, id)} — rank vs industry peers`, group: "tracked_peer" }))),
  entry: (pitch, id) => {
    const value = pitch.features?.[TRACKED_SPECS[id].peerFeature]?.value;
    return typeof value === "number" && Number.isFinite(value) ? { value, missing: false } : { value: null, missing: true };
  },
  seedOffset: 601,
});

/** The Mandate Score family: one metric, the pitch's score /10 (missing when unscored). */
function scoreFamily(scoreByPitchId) {
  return Object.freeze({
    catalog: Object.freeze([Object.freeze({ id: "mandateScore", label: `Mandate Score (0-${SCORE_SCALE})`, group: "mandate_score" })]),
    entry: (pitch) => {
      const score = scoreByPitchId.get(pitch.id);
      return Number.isFinite(score) ? { value: score, missing: false } : { value: null, missing: true };
    },
    seedOffset: 201,
  });
}

/** The full mandate total family: the live scorer's 0-100 total (missing for pitches without one). */
const MANDATE_TOTAL_FAMILY = Object.freeze({
  catalog: Object.freeze([Object.freeze({ id: "mandateTotal", label: "Mandate total (0-100, live scorer)", group: "mandate_total" })]),
  entry: (pitch) => {
    const total = mandateTotalFor(pitch);
    return total == null ? { value: null, missing: true } : { value: total, missing: false };
  },
  seedOffset: 301,
});

function analyzeMetrics(rows, options, family = RAW_FAMILY) {
  const blocks = family.catalog.map((feature, index) => {
    const present = rows.filter((r) => !family.entry(r.pitch, feature.id)?.missing);
    const missing = rows.filter((r) => family.entry(r.pitch, feature.id)?.missing);
    const xsRaw = present.map((r) => family.entry(r.pitch, feature.id).value);
    const ys = present.map((r) => r.outcome.excessReturn);
    const clusters = present.map((r) => r.cluster);
    const sd = xsRaw.length >= 2 ? Math.sqrt(variance(xsRaw)) : null;
    const mx = mean(xsRaw);
    const xs = sd > 0 ? xsRaw.map((x) => (x - mx) / sd) : xsRaw; // per-1-SD slope
    const correlation = sd > 0 ? correlationBlock(xs, ys, clusters, options, options.seed + family.seedOffset + index) : { rho: null, ci95: null };
    const reg = sd > 0 ? clusteredSlope(xs, ys, clusters) : null;
    const meanPresent = mean(ys);
    const meanMissing = mean(missing.map((r) => r.outcome.excessReturn));
    return {
      id: feature.id,
      label: feature.label,
      group: feature.group,
      coverage: { present: present.length, missing: missing.length },
      clusters: new Set(clusters).size,
      spearman: correlation,
      excessReturnPerSd: {
        estimate: round(reg?.slope),
        se: round(reg?.se),
        ci95: reg?.ci95 ? [round(reg.ci95[0]), round(reg.ci95[1])] : null,
        pValue: round(reg?.p, 6),
      },
      missingVsPresent: {
        meanExcessPresent: round(meanPresent),
        meanExcessMissing: round(meanMissing),
        difference: meanPresent != null && meanMissing != null ? round(meanPresent - meanMissing) : null,
      },
      _p: reg?.p ?? null,
    };
  });
  const q = benjaminiHochberg(blocks.map((b) => b._p));
  return blocks
    .map(({ _p, ...block }, i) => ({
      ...block,
      excessReturnPerSd: { ...block.excessReturnPerSd, qValue: round(q[i], 6) },
      verdict: verdictFor({
        n: block.coverage.present,
        clusters: block.clusters,
        estimate: block.excessReturnPerSd.estimate,
        ci: block.spearman.ci95,
        significant: q[i] != null && q[i] < options.fdr,
        options,
        subject: block.label.toLowerCase(),
      }),
    }))
    .sort((a, b) => Math.abs(b.spearman.rho ?? 0) - Math.abs(a.spearman.rho ?? 0));
}

/**
 * Fill-rate report over every stored pitch (not period-specific): for each metric,
 * how often it was ranked against peers, and when it was not, why. This is what
 * shows real peer coverage once pitches come from live data.
 */
export function buildDataCoverage(pitches = []) {
  const total = pitches.length;
  const withPeers = pitches.filter((p) => p.peers);
  const peerRankStatus = {};
  for (const id of PEER_RANK_METRIC_IDS) {
    const counts = { ...Object.fromEntries(PEER_RANK_STATUSES.map((status) => [status, 0])), not_recorded: 0 };
    for (const pitch of pitches) counts[pitch.peers?.ranks?.[id]?.status ?? "not_recorded"] += 1;
    peerRankStatus[id] = { ...counts, rankedShare: total ? round(counts.ranked / total, 4) : null };
  }
  const tally = (key) => withPeers.reduce((acc, p) => ({ ...acc, [p[key]]: (acc[p[key]] ?? 0) + 1 }), {});
  const missingReasons = {};
  for (const feature of FEATURE_CATALOG) {
    const counts = {};
    for (const pitch of pitches) {
      const entry = pitch.features?.[feature.id];
      if (!entry?.missing) continue;
      const reason = MISSING_REASONS.includes(entry.missingReason) ? entry.missingReason : "unrecorded";
      counts[reason] = (counts[reason] ?? 0) + 1;
    }
    missingReasons[feature.id] = { present: pitches.filter((p) => !p.features?.[feature.id]?.missing).length, missing: counts };
  }
  return {
    pitches: total,
    pitchesWithPeerData: withPeers.length,
    peerSetLevel: tally("level"),
    peerSetMode: tally("mode"),
    peerSetReason: Object.fromEntries(Object.entries(tally("reason")).filter(([k]) => k !== "null")),
    peerRankStatus,
    missingReasons,
  };
}

/**
 * Build the full report.
 * @param {object} args
 * @param {object[]} args.pitches  records from buildPitch
 * @param {object[]} args.outcomes rows from gradePitch (only status "matured" are used)
 */
export function analyzePitchLab({ pitches = [], outcomes = [], horizons = null, periods = null, now = new Date(), options = {} } = {}) {
  const opts = { ...DEFAULT_ANALYSIS_OPTIONS, ...options };
  const pitchById = new Map(pitches.map((p) => [p.id, p]));
  const matured = outcomes.filter((o) => o.status === "matured" && Number.isFinite(o.excessReturn) && pitchById.has(o.pitchId));
  const horizonList = horizons ?? [...new Set(matured.map((o) => o.horizonDays))].sort((a, b) => a - b);
  const periodList = periods ?? defaultPeriods(pitches, now);
  const sources = [...new Set(pitches.map((p) => p.provenance?.source).filter(Boolean))].sort();
  const scoreFamilyForReport = scoreFamily(new Map(pitches.map((p) => [p.id, scoreBreakdownFor(p).score])));
  const hasLegacyConviction = pitches.some((p) => convictionScaleOf(p) === LEGACY_CONVICTION_SCALE);

  const reportPeriods = periodList.map((period) => ({
    ...period,
    pitchCount: pitches.filter((p) => inPeriod(p, period)).length,
    horizons: horizonList.map((horizonDays) => {
      const rows = matured
        .filter((o) => o.horizonDays === horizonDays)
        .map((o) => ({ outcome: o, pitch: pitchById.get(o.pitchId), cluster: clusterKey(o, opts.clusterBy) }))
        .filter((r) => inPeriod(r.pitch, period));
      const ys = rows.map((r) => r.outcome.excessReturn);
      return {
        horizonDays,
        graded: rows.length,
        clusters: new Set(rows.map((r) => r.cluster)).size,
        meanExcessReturn: round(mean(ys)),
        hitRate: rows.length ? round(ys.filter((y) => y > 0).length / rows.length, 4) : null,
        conviction: analyzeConviction(rows, opts, CONVICTION_SCALE),
        convictionLegacy: hasLegacyConviction ? analyzeConviction(rows, opts, LEGACY_CONVICTION_SCALE) : null,
        metrics: analyzeMetrics(rows, opts),
        peerMetrics: analyzeMetrics(rows, opts, PEER_FAMILY),
        mandateScore: analyzeMetrics(rows, opts, scoreFamilyForReport)[0],
        mandateTotal: analyzeMetrics(rows, opts, MANDATE_TOTAL_FAMILY)[0],
      };
    }),
  }));

  // Week-by-week view of the nine mandate metrics. Its Aggregate column is the all-time
  // peerMetrics block above, so the matrix and the report can never disagree.
  const allTime = reportPeriods.find((period) => period.id === "all");
  // All-time only, and only for the matrix: the share family is not a per-period report block.
  const shareAggregates = Object.fromEntries(horizonList.map((horizonDays) => {
    const rows = matured
      .filter((o) => o.horizonDays === horizonDays)
      .map((o) => ({ outcome: o, pitch: pitchById.get(o.pitchId), cluster: clusterKey(o, opts.clusterBy) }));
    return [horizonDays, analyzeMetrics(rows, opts, SHARE_FAMILY)];
  }));
  const allTimeRows = (horizonDays) => matured
    .filter((o) => o.horizonDays === horizonDays)
    .map((o) => ({ outcome: o, pitch: pitchById.get(o.pitchId), cluster: clusterKey(o, opts.clusterBy) }));
  const trackedAggregates = {
    raw: Object.fromEntries(horizonList.map((h) => [h, analyzeMetrics(allTimeRows(h), opts, TRACKED_RAW_FAMILY)])),
    peer_percentile: Object.fromEntries(horizonList.map((h) => [h, analyzeMetrics(allTimeRows(h), opts, TRACKED_PEER_FAMILY)])),
  };
  const weeklyMatrix = buildWeeklyMatrix({
    pitches,
    outcomes: matured,
    horizons: horizonList,
    aggregates: allTime ? Object.fromEntries(allTime.horizons.map((h) => [h.horizonDays, h.peerMetrics])) : null,
    shareAggregates,
    trackedAggregates,
    trackedSpecs: TRACKED_SPECS,
    options: { minSample: opts.minSample, minClusters: opts.minClusters, seed: opts.seed, ...(opts.matrix ?? {}) },
  });

  return {
    schemaVersion: REPORT_SCHEMA_VERSION,
    gradingVersion: GRADING_VERSION,
    generatedAt: new Date(now).toISOString(),
    dataSources: sources,
    isSyntheticDemo: sources.includes("synthetic_demo"),
    dataCoverage: buildDataCoverage(pitches),
    totals: {
      pitches: pitches.length,
      gradedByHorizon: Object.fromEntries(horizonList.map((h) => [h, matured.filter((o) => o.horizonDays === h).length])),
    },
    assumptions: {
      benchmark: [...new Set(matured.map((o) => o.benchmark))],
      costPerSide: [...new Set(matured.map((o) => o.costPerSide))],
      success: "Excess return: the stock's return after round-trip costs minus the benchmark's return over the same sessions.",
    },
    options: opts,
    convictionScale: CONVICTION_SCALE,
    convictionRubric: CONVICTION_RUBRIC,
    legacyConvictionRubric: hasLegacyConviction ? LEGACY_CONVICTION_RUBRIC : null,
    periods: reportPeriods,
    weeklyMatrix,
    // Estimate revisions: vendor-reported vs self-measured 30-day change. Shadow only, never scored.
    vendorRevisionShadow: buildVendorRevisionShadow(pitches),
  };
}
