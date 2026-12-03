import { test } from "node:test";
import assert from "node:assert/strict";

import { analyzePitchLab, isoWeekKey } from "../lib/pitch-lab/analysis.js";
import { FEATURE_CATALOG } from "../lib/pitch-lab/features.js";
import { PEER_RANK_METRIC_IDS } from "../lib/pitch-lab/peer-rank.js";
import { seededRandom } from "../lib/pitch-lab/stats.js";
import { TRACKED_METRICS } from "../config/scoring/mandate-v2.js";
import { WEEKLY_MATRIX_VERSION, buildWeeklyMatrix as buildMatrixRaw, isoWeekKey as matrixWeekKey, trimWeeklyMatrix } from "../lib/pitch-lab/weekly-matrix.js";

const DAY_MS = 86_400_000;
// The analysis passes the tracked 0-weight metric specs; tests do the same.
const buildWeeklyMatrix = (args) => buildMatrixRaw({ trackedSpecs: TRACKED_METRICS["agent-1"].E.metrics, ...args });
// Every stored pitch records every catalog feature; here they are all "missing" so only the peer ranks carry signal.
const NO_FEATURES = Object.fromEntries(FEATURE_CATALOG.map((feature) => [feature.id, { value: null, missing: true }]));
const addDays = (dateStr, days) => new Date(Date.parse(`${dateStr}T12:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);

/**
 * Synthetic graded pitches: `weeks` ISO weeks from Monday 2026-01-05, `perWeek` pitches each.
 * `effects` maps a metric id to how strongly its peer percentile drives the excess return
 * (may be a function of the week index); every other ranked metric is pure noise.
 */
function synthetic({ weeks = 10, perWeek = 30, effects = {}, ranked = ["revGrowth", "epsTrajectory", "marginTrend", "peerValuation", "balanceSheet"], seed = 7, horizons = [10] } = {}) {
  const random = seededRandom(seed);
  const pitches = [];
  const outcomes = [];
  for (let w = 0; w < weeks; w += 1) {
    for (let i = 0; i < perWeek; i += 1) {
      const id = `p-${w}-${i}`;
      const entryDate = addDays("2026-01-05", w * 7 + (i % 5));
      const ranks = {};
      let signal = 0;
      for (const metricId of ranked) {
        const percentile = random();
        ranks[metricId] = { status: "ranked", percentile, peerCount: 12 };
        const effect = typeof effects[metricId] === "function" ? effects[metricId](w) : effects[metricId] ?? 0;
        signal += effect * (percentile - 0.5);
      }
      pitches.push({ id, ticker: `T${w}${i}`, pitchedAt: `${addDays(entryDate, -1)}T23:40:00Z`, conviction: 5, convictionScale: 10, features: NO_FEATURES, peers: { ranks } });
      for (const horizonDays of horizons) {
        outcomes.push({ pitchId: id, horizonDays, status: "matured", entryDate, excessReturn: signal + (random() - 0.5) * 0.04, benchmarkReturn: 0.01, benchmark: "SPY", costPerSide: 0.001 });
      }
    }
  }
  return { pitches, outcomes };
}
const row = (matrix, id, horizonDays = 10) => matrix.horizons.find((h) => h.horizonDays === horizonDays).metrics.find((m) => m.id === id);

test("the matrix always has the nine mandate metrics, in mandate order, and one column per entry week", () => {
  const { pitches, outcomes } = synthetic({ weeks: 4 });
  const matrix = buildWeeklyMatrix({ pitches, outcomes });
  assert.equal(matrix.version, WEEKLY_MATRIX_VERSION);
  const [horizon] = matrix.horizons;
  // The nine mandate metrics, then the nine tracked 0-weight ones (category E).
  assert.deepEqual(horizon.metrics.filter((m) => m.group === "mandate").map((m) => m.id), [...PEER_RANK_METRIC_IDS]);
  assert.deepEqual(horizon.metrics.filter((m) => m.group === "tracked").map((m) => m.id), ["momentum1m", "momentum3m", "atrBelow20dHigh", "priceVs200dma", "rsi14", "relativeVolume", "operatingMargin", "fcfYield", "daysToEarnings"]);
  assert.deepEqual(horizon.metrics.map((m) => m.group), [...Array(9).fill("mandate"), ...Array(9).fill("tracked")]);
  assert.deepEqual(horizon.weeks.map((w) => w.week), ["2026-W02", "2026-W03", "2026-W04", "2026-W05"]);
  assert.deepEqual(horizon.weeks.map((w) => w.weekStart), ["2026-01-05", "2026-01-12", "2026-01-19", "2026-01-26"]);
  assert.equal(horizon.weeks[0].graded, 30);
  assert.equal(horizon.weeks[0].meanBenchmarkReturn, 0.01);
  for (const metric of horizon.metrics) assert.equal(metric.cells.length, 4);
  // A metric nobody ranked is still listed, with empty cells and no numbers.
  const never = row(matrix, "thirteenF");
  assert.equal(never.aggregate.n, 0);
  assert.equal(never.aggregate.rho, null);
  assert.ok(never.cells.every((cell) => cell.n === 0 && cell.rho === null && cell.spread === null));
  assert.equal(never.consistency.score, null);
  assert.equal(matrixWeekKey("2026-01-05"), isoWeekKey("2026-01-05"));
});

test("a pitch belongs to the week of its ENTRY date, not the week it was pitched", () => {
  // Pitched Friday evening 2026-01-09, entered Monday 2026-01-12 → week 3.
  const pitches = [{ id: "fri", pitchedAt: "2026-01-09T23:40:00Z", peers: { ranks: { revGrowth: { status: "ranked", percentile: 0.8 } } } }];
  const outcomes = [{ pitchId: "fri", horizonDays: 5, status: "matured", entryDate: "2026-01-12", excessReturn: 0.02, benchmarkReturn: 0 }];
  const matrix = buildWeeklyMatrix({ pitches, outcomes });
  assert.deepEqual(matrix.horizons[0].weeks.map((w) => w.week), ["2026-W03"]);
});

test("planted effects come out with the right sign, weekly tally and consistency", () => {
  const { pitches, outcomes } = synthetic({ effects: { revGrowth: 0.08, peerValuation: -0.08 } });
  const matrix = buildWeeklyMatrix({ pitches, outcomes });
  const strong = row(matrix, "revGrowth");
  assert.ok(strong.aggregate.rho > 0.4, `positive metric: ${strong.aggregate.rho}`);
  assert.equal(strong.weeksUsed, 10);
  assert.equal(strong.weeksPositive, 10);
  assert.ok(strong.consistency.score > 2, `reliable week to week: ${strong.consistency.score}`);
  assert.ok(strong.cells.some((cell) => cell.significant));
  assert.ok(strong.spread.overall > 0.03, "the top fifth beat the bottom fifth");
  assert.equal(strong.spread.weeksUsed, 10);
  assert.ok(strong.spread.sdWeekly < strong.spread.meanWeekly, "a stable spread varies less than its own size");

  const backwards = row(matrix, "peerValuation");
  assert.ok(backwards.aggregate.rho < -0.4);
  assert.equal(backwards.weeksNegative, 10);
  assert.ok(backwards.consistency.score < -2);
  assert.ok(backwards.spread.overall < -0.03);

  const noise = row(matrix, "marginTrend");
  assert.ok(Math.abs(noise.aggregate.rho) < 0.15, `noise stays near zero: ${noise.aggregate.rho}`);
  assert.ok(noise.weeksPositive < 10 && noise.weeksNegative < 10);
});

test("one bad week does not sink a metric: the aggregate holds and the tally shows the week", () => {
  const { pitches, outcomes } = synthetic({ effects: { revGrowth: (week) => (week === 4 ? -0.08 : 0.08) } });
  const metric = row(buildWeeklyMatrix({ pitches, outcomes }), "revGrowth");
  assert.ok(metric.cells[4].rho < 0, "the bad week is visible in its own column");
  assert.equal(metric.weeksPositive, 9);
  assert.equal(metric.weeksNegative, 1);
  assert.ok(metric.aggregate.rho > 0.25, `aggregate still clearly positive: ${metric.aggregate.rho}`);
  assert.ok(metric.consistency.score > 0);
});

test("a thin weekly cell reports its count and no correlation; immature outcomes are left out", () => {
  const { pitches, outcomes } = synthetic({ weeks: 3, perWeek: 12, effects: { revGrowth: 0.08 } });
  // Week 2: all but 6 pitches have not matured yet.
  const thinned = outcomes.map((o) => {
    const [, week, index] = o.pitchId.split("-").map(Number);
    return week === 1 && index >= 6 ? { ...o, status: "immature", excessReturn: undefined } : o;
  });
  const matrix = buildWeeklyMatrix({ pitches, outcomes: thinned });
  const metric = row(matrix, "revGrowth");
  assert.equal(matrix.horizons[0].weeks[1].graded, 6);
  assert.deepEqual({ n: metric.cells[1].n, rho: metric.cells[1].rho, spread: metric.cells[1].spread, significant: metric.cells[1].significant }, { n: 6, rho: null, spread: null, significant: false });
  assert.equal(metric.cells[0].n, 12);
  assert.notEqual(metric.cells[0].rho, null);
  assert.equal(metric.weeksUsed, 2);
  assert.equal(metric.consistency.score, null, "two usable weeks are not enough for a consistency score");
});

test("the top-vs-bottom spread is the top fifth's mean excess return minus the bottom fifth's", () => {
  const percentiles = [0.05, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.9, 0.95];
  const returns = [-0.03, -0.01, 0, 0.01, 0, 0.02, 0.01, 0, 0.04, 0.06];
  const pitches = percentiles.map((percentile, i) => ({ id: `s${i}`, pitchedAt: "2026-01-05T23:40:00Z", peers: { ranks: { revGrowth: { status: "ranked", percentile } } } }));
  const outcomes = returns.map((excessReturn, i) => ({ pitchId: `s${i}`, horizonDays: 5, status: "matured", entryDate: "2026-01-06", excessReturn, benchmarkReturn: 0 }));
  const metric = row(buildWeeklyMatrix({ pitches, outcomes }), "revGrowth", 5);
  // top fifth = 0.9, 0.95 → mean 0.05; bottom fifth = 0.05, 0.1 → mean -0.02.
  assert.equal(metric.cells[0].spread, 0.07);
  assert.equal(metric.spread.overall, 0.07);
  assert.equal(metric.spread.sdWeekly, null, "one week has no week-to-week variation to report");
});

test("a metric clearly weaker than the others is flagged even when the others are only modest", () => {
  const { pitches, outcomes } = synthetic({
    weeks: 12, perWeek: 40,
    effects: { revGrowth: 0.02, epsTrajectory: 0.02, marginTrend: 0.02, peerValuation: 0.02, balanceSheet: -0.03 },
  });
  const matrix = buildWeeklyMatrix({ pitches, outcomes });
  const weak = row(matrix, "balanceSheet");
  assert.equal(weak.relative.status, "below_others");
  assert.ok(weak.relative.ci95[1] < 0, "the whole interval of the difference sits below zero");
  assert.equal(weak.relative.comparedWith, 4);
  assert.equal(row(matrix, "revGrowth").relative.status, "in_line");
  // A metric with no data is never compared.
  assert.deepEqual({ status: row(matrix, "thirteenF").relative.status, reason: row(matrix, "thirteenF").relative.reason }, { status: "unavailable", reason: "no_data_for_metric" });
  // Deterministic: the same inputs give the same intervals.
  assert.deepEqual(buildWeeklyMatrix({ pitches, outcomes }), matrix);
});

test("the weaker/stronger test is withheld below the sample minimums", () => {
  const { pitches, outcomes } = synthetic({ weeks: 3, perWeek: 12, effects: { balanceSheet: -0.08 } });
  const weak = row(buildWeeklyMatrix({ pitches, outcomes }), "balanceSheet");
  assert.deepEqual({ status: weak.relative.status, reason: weak.relative.reason, ci95: weak.relative.ci95 }, { status: "unavailable", reason: "not_enough_graded_pitches", ci95: null });
});

test("the report carries the matrix, and its Aggregate column is the report's own peer-rank block", () => {
  const { pitches, outcomes } = synthetic({ weeks: 9, perWeek: 12, effects: { revGrowth: 0.08 }, horizons: [5, 10] });
  const report = analyzePitchLab({ pitches, outcomes, now: new Date("2026-04-01T00:00:00Z"), options: { bootstrapIterations: 200, matrix: { relativeIterations: 100 } } });
  assert.deepEqual(report.weeklyMatrix.horizons.map((h) => h.horizonDays), [5, 10]);
  const all = report.periods.find((p) => p.id === "all");
  for (const horizon of all.horizons) {
    for (const block of horizon.peerMetrics) {
      const metric = row(report.weeklyMatrix, block.id, horizon.horizonDays);
      assert.equal(metric.aggregate.rho, block.spearman.rho);
      assert.deepEqual(metric.aggregate.ci95, block.spearman.ci95);
      assert.equal(metric.aggregate.verdict, block.verdict.label);
      assert.equal(metric.aggregate.excessReturnPerSd.qValue, block.excessReturnPerSd.qValue);
      assert.equal(metric.aggregate.n, block.coverage.present);
    }
  }
  assert.equal(row(report.weeklyMatrix, "revGrowth", 10).aggregate.verdict, "positive");
  assert.doesNotThrow(() => JSON.stringify(report.weeklyMatrix));
});

test("trimWeeklyMatrix keeps the most recent weeks and leaves the aggregate alone", () => {
  const { pitches, outcomes } = synthetic({ weeks: 6, perWeek: 12, effects: { revGrowth: 0.08 } });
  const matrix = buildWeeklyMatrix({ pitches, outcomes });
  const trimmed = trimWeeklyMatrix(matrix, 4);
  assert.deepEqual(trimmed.horizons[0].weeks.map((w) => w.week), ["2026-W04", "2026-W05", "2026-W06", "2026-W07"]);
  assert.equal(trimmed.horizons[0].weeksOmitted, 2);
  assert.equal(row(trimmed, "revGrowth").cells.length, 4);
  assert.deepEqual(row(trimmed, "revGrowth").aggregate, row(matrix, "revGrowth").aggregate);
  assert.equal(row(trimmed, "revGrowth").weeksUsed, 6, "the tally still counts every week");
  assert.equal(matrix.horizons[0].weeks.length, 6, "the original is not modified");
  assert.equal(trimWeeklyMatrix(null, 4), null);
});

// ─── Metrics with no peer rank, and overlap between metrics ──────────────────

/** Give every synthetic pitch a stored 0-100 score whose revBeat points depend on `beat(pitch)`. */
function withRevBeatPoints({ pitches, outcomes }, effect = 0.08) {
  const random = seededRandom(99);
  const share = new Map();
  const scored = pitches.map((pitch) => {
    const fraction = [0, 0.5, 0.75, 1][Math.floor(random() * 4)];
    share.set(pitch.id, fraction);
    return { ...pitch, mandateScore: { status: "scored", total: 50, perMetric: { revBeat: { points: fraction * 10, maxPoints: 10, missing: false, fallbackMethod: "absolute", percentile: null }, thirteenF: { points: null, maxPoints: 6, missing: true } } } };
  });
  return { pitches: scored, outcomes: outcomes.map((o) => ({ ...o, excessReturn: o.excessReturn + effect * (share.get(o.pitchId) - 0.5) })) };
}

test("a metric with no peer rank is read on its share of mandate points instead of staying empty", () => {
  const data = withRevBeatPoints(synthetic({ effects: { revGrowth: 0.08 } }));
  const matrix = buildWeeklyMatrix(data);
  const beat = row(matrix, "revBeat");
  assert.equal(beat.basis, "points_share");
  assert.equal(beat.aggregate.n, 300);
  assert.ok(beat.aggregate.rho > 0.3, `fixed-band metric shows its planted effect: ${beat.aggregate.rho}`);
  assert.equal(beat.weeksUsed, 10);
  // Peer-ranked metrics keep the finer percentile basis; a metric with no data at all stays empty.
  assert.equal(row(matrix, "revGrowth").basis, "peer_percentile");
  assert.equal(row(matrix, "thirteenF").aggregate.n, 0);
  // The report's aggregate for a points-share metric is the report's own points-share block.
  const report = analyzePitchLab({ ...data, now: new Date("2026-04-01T00:00:00Z"), options: { bootstrapIterations: 200, matrix: { relativeIterations: 100 } } });
  const reported = row(report.weeklyMatrix, "revBeat");
  assert.equal(reported.basis, "points_share");
  assert.equal(reported.aggregate.verdict, "positive");
  assert.ok(Number.isFinite(reported.aggregate.excessReturnPerSd.qValue));
});

test("peers must cover at least half of the scorable pitches to stay the basis", () => {
  const base = withRevBeatPoints(synthetic({ weeks: 4, perWeek: 20 }));
  // revBeat peer-ranked on only 10 of 80 pitches: too few, so the points share is used for all 80.
  const few = { ...base, pitches: base.pitches.map((p, i) => (i < 10 ? { ...p, peers: { ranks: { ...p.peers.ranks, revBeat: { status: "ranked", percentile: 0.5 } } } } : p)) };
  assert.deepEqual({ basis: row(buildWeeklyMatrix(few), "revBeat").basis, n: row(buildWeeklyMatrix(few), "revBeat").aggregate.n }, { basis: "points_share", n: 80 });
  const most = { ...base, pitches: base.pitches.map((p, i) => (i < 50 ? { ...p, peers: { ranks: { ...p.peers.ranks, revBeat: { status: "ranked", percentile: (i % 10) / 10 } } } } : p)) };
  assert.deepEqual({ basis: row(buildWeeklyMatrix(most), "revBeat").basis, n: row(buildWeeklyMatrix(most), "revBeat").aggregate.n }, { basis: "peer_percentile", n: 50 });
});

test("two metrics that rank the same pitches the same way are reported as overlapping", () => {
  const data = synthetic({ weeks: 4, perWeek: 20 });
  const twinned = { ...data, pitches: data.pitches.map((p) => ({ ...p, peers: { ranks: { ...p.peers.ranks, epsTrajectory: { status: "ranked", percentile: Math.min(1, p.peers.ranks.revGrowth.percentile * 0.9 + 0.05) } } } })) };
  const [horizon] = buildWeeklyMatrix(twinned).horizons;
  assert.equal(horizon.overlaps.length, 1);
  assert.deepEqual({ a: horizon.overlaps[0].a, b: horizon.overlaps[0].b, n: horizon.overlaps[0].n }, { a: "revGrowth", b: "epsTrajectory", n: 80 });
  assert.ok(horizon.overlaps[0].rho > 0.95);
  assert.deepEqual(buildWeeklyMatrix(data).horizons[0].overlaps, [], "independent metrics are not flagged");
});

test("tracked metrics are read on their raw value, sign-flipped when lower is assumed better, or on their peer rank when peers cover them", () => {
  const { pitches, outcomes } = synthetic({ weeks: 4, perWeek: 20 });
  // atrBelow20dHigh: lower assumed better. Plant "closer to the high did better".
  const random = seededRandom(5);
  const withFeatures = pitches.map((p) => ({ ...p, features: { ...p.features, atrBelow20dHigh: { value: random() * 4 }, operatingMargin: { value: random() }, operatingMarginPeerPct: { value: random() } } }));
  const atrOf = new Map(withFeatures.map((p) => [p.id, p.features.atrBelow20dHigh.value]));
  const planted = outcomes.map((o) => ({ ...o, excessReturn: o.excessReturn - 0.03 * atrOf.get(o.pitchId) }));
  const matrix = buildWeeklyMatrix({ pitches: withFeatures, outcomes: planted });
  const atrRow = row(matrix, "atrBelow20dHigh");
  assert.equal(atrRow.basis, "raw");
  assert.ok(atrRow.aggregate.rho > 0.4, `sign-flipped: closer to the high worked, as assumed (${atrRow.aggregate.rho})`);
  assert.equal(row(matrix, "operatingMargin").basis, "peer_percentile", "peer rank used where it covers the pitches");
  assert.equal(row(matrix, "fcfYield").aggregate.n, 0, "no data: listed, empty");
});