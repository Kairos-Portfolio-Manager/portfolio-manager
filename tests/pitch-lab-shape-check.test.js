import { test } from "node:test";
import assert from "node:assert/strict";

import { checkBands, checkShape, formatShapeValue, shapeSuggestion } from "../lib/pitch-lab/shape-check.js";
import { summarizeShapes } from "../lib/pitch-lab/mandate-review.js";
import { conclusionText } from "../lib/pitch-lab/review-summary.js";
import { formatMandateReviewTelegram } from "../lib/pitch-lab/telegram.js";
import { seededRandom } from "../lib/pitch-lab/stats.js";

// 240 pitches over 12 entry weeks; x uniform in [0, 1), y = f(x) + noise.
function series(f, { n = 240, weeks = 12, noise = 0.01, seed = 7, basis = "raw" } = {}) {
  const random = seededRandom(seed);
  const xs = [];
  const ys = [];
  const wk = [];
  for (let i = 0; i < n; i += 1) {
    const x = random();
    xs.push(x);
    ys.push(f(x) + (random() - 0.5) * 2 * noise);
    wk.push(`2026-W${String(i % weeks).padStart(2, "0")}`);
  }
  return { xs, ys, weeks: wk, basis };
}

test("a metric whose top fifth clearly beats its bottom fifth reads as rising", () => {
  const out = checkShape(series((x) => 0.05 * x));
  assert.equal(out.status, "checked");
  assert.equal(out.shape, "rising");
  assert.equal(out.buckets.length, 5);
  assert.ok(out.topMinusBottom.difference > 0);
  assert.ok(out.topMinusBottom.ci[0] > 0);
});

test("a metric working backwards reads as falling and the suggestion says to flip it", () => {
  const out = checkShape(series((x) => -0.05 * x));
  assert.equal(out.shape, "falling");
  const text = shapeSuggestion("RSI", out, { metricId: "rsi14", basis: "raw" });
  assert.match(text, /^RSI looks backwards: its lowest fifth beat its highest by \+\d+\.\d% vs SPY\. Consider flipping its direction\.$/);
});

test("a middle range beating both ends reads as a sweet spot, with the range in plain units", () => {
  const out = checkShape(series((x) => -0.2 * (x - 0.5) ** 2));
  assert.equal(out.shape, "sweet_spot");
  assert.ok(out.sweetSpot.difference > 0);
  assert.ok(out.sweetSpot.ci[0] > 0);
  assert.ok(out.sweetSpot.bucket > 1 && out.sweetSpot.bucket < 5);
  const text = shapeSuggestion("Below 20d high", out, { metricId: "atrBelow20dHigh", basis: "raw" });
  assert.match(text, /^Below 20d high has a sweet spot: the middle of its range beat both ends by \+.*ATRs below the high did best\./);
});

test("pure noise reads as flat and produces no suggestion", () => {
  const out = checkShape(series(() => 0, { noise: 0.05 }));
  assert.equal(out.shape, "flat");
  assert.equal(shapeSuggestion("X", out), null);
});

test("noise does not produce sweet spots or direction findings across many seeds", () => {
  let findings = 0;
  for (let seed = 1; seed <= 40; seed += 1) {
    const out = checkShape(series(() => 0, { noise: 0.05, seed }));
    if (out.shape !== "flat") findings += 1;
  }
  assert.ok(findings <= 2, `${findings} of 40 noise series gave a finding`);
});

test("too few pitches or weeks is not_enough_data; fixed-band scores are not checked", () => {
  assert.equal(checkShape(series((x) => x, { n: 30 })).status, "not_enough_data");
  assert.equal(checkShape(series((x) => x, { weeks: 2 })).status, "not_enough_data");
  assert.equal(checkShape({ ...series((x) => x), basis: "points_share" }).status, "not_checked");
  assert.equal(shapeSuggestion("X", { status: "not_enough_data" }), null);
});

test("ranges are reported in natural units when lower is better", () => {
  const s = series((x) => 0.05 * x);
  const flipped = { ...s, xs: s.xs.map((x) => -x) }; // direction-adjusted, as the matrix stores it
  const out = checkShape(flipped, { higherIsBetter: false });
  assert.ok(out.buckets.every((b) => b.low >= 0 && b.high >= b.low));
});

test("band check flags a top-25% band clearly beating the top-10% band", () => {
  const s = series((x) => (x >= 0.75 && x < 0.9 ? 0.03 : x >= 0.9 ? 0.01 : 0), { n: 400, basis: "peer_percentile" });
  const out = checkBands(s);
  assert.deepEqual(out.bands.map((b) => b.label), ["top 10%", "top 25%", "top third", "above median", "bottom half"]);
  assert.match(out.note, /top-25% band clearly beat its top-10% band/);
  const fine = checkBands(series((x) => 0.05 * x, { n: 400, basis: "peer_percentile" }));
  assert.equal(fine.note, null);
  assert.equal(checkBands(series((x) => x)), null, "raw metrics have no mandate bands");
});

test("values format as peer percentiles, percents or units", () => {
  assert.equal(formatShapeValue("revGrowth", "peer_percentile", 0.81), "81st pct of peers");
  assert.equal(formatShapeValue("revGrowth", "peer_percentile", 0.12), "12th pct of peers");
  assert.equal(formatShapeValue("momentum1m", "raw", 0.042), "4.2%");
  assert.equal(formatShapeValue("rsi14", "raw", 63.4), "63 RSI");
  assert.equal(formatShapeValue("atrBelow20dHigh", "raw", 1.5), "1.5 ATRs below the high");
  assert.equal(formatShapeValue("rsi14", "raw", null), "n/a");
});

// ---- review-level summary, confirmation across holding periods, and output ----

const falling = checkShape(series((x) => -0.05 * x));
const flat = checkShape(series(() => 0, { noise: 0.05 }));
const metric = (id, shape, extra = {}) => ({ id, label: id, group: "tracked", basis: "raw", shape, bands: null, ...extra });
const matrix = (h10, h20) => ({ horizons: [
  { horizonDays: 10, metrics: h10 },
  ...(h20 ? [{ horizonDays: 20, metrics: h20 }] : []),
] });

test("a falling finding confirmed at another holding period becomes a suggestion", () => {
  const out = summarizeShapes(matrix([metric("rsi14", falling)], [metric("rsi14", falling)]), 10);
  assert.equal(out.horizonDays, 10);
  assert.equal(out.checked, 1);
  assert.equal(out.findings.length, 1);
  assert.match(out.findings[0].suggestion, /^RSI.*looks backwards/);
  assert.doesNotMatch(out.findings[0].suggestion, /Seen at/);
});

test("a finding the other holding period disagrees with is held back as unconfirmed", () => {
  const out = summarizeShapes(matrix([metric("rsi14", falling)], [metric("rsi14", flat)]), 10);
  assert.equal(out.findings.length, 0);
  assert.equal(out.rows[0].unconfirmed, true);
  assert.equal(out.rows[0].suggestion, null);
});

test("with no other period checked yet the finding stands, marked as one period only", () => {
  const out = summarizeShapes(matrix([metric("rsi14", falling)], [metric("rsi14", { status: "not_enough_data" })]), 10);
  assert.match(out.findings[0].suggestion, /\(Seen at 10 days only so far\.\)$/);
});

test("band notes come through even when the shape itself is fine", () => {
  const out = summarizeShapes(matrix([metric("revGrowth", flat, { group: "mandate", basis: "peer_percentile", bands: { note: "its top-25% band clearly beat its top-10% band; the full-points threshold may be set too high" } })]), 10);
  assert.equal(out.findings.length, 1);
  assert.match(out.findings[0].bandNote, /top-25% band/);
  assert.equal(summarizeShapes(null, 10), null);
});

test("Telegram and the paste-ready conclusion carry shape findings; a clean check is one line", () => {
  const shape = summarizeShapes(matrix([metric("rsi14", falling)], [metric("rsi14", falling)]), 10);
  const base = { status: "ok", period: "2026-12-04", agentId: "agent-1", gradedPitches: 240, independentWeeks: 12, adjustments: { horizonDays: 10, rows: [] }, summary: { headline: "This week: no change.", lines: [] } };
  const tg = formatMandateReviewTelegram({ ...base, shape });
  assert.match(tg, /Shape check \(10-day; how a metric is scored, not how much it counts\)\n• RSI.*looks backwards/);
  const conclusion = conclusionText({ ...base, shape });
  assert.match(conclusion, /Shape check \(how a metric is scored.*needing your approval\):\n- RSI.*looks backwards/);

  const clean = summarizeShapes(matrix([metric("rsi14", flat), metric("revBeat", { status: "not_enough_data" })]), 10);
  assert.match(formatMandateReviewTelegram({ ...base, shape: clean }), /Shape check \(10-day\): no scale changes suggested\. 1 metrics checked, 1 need more pitches\./);
  assert.doesNotMatch(conclusionText({ ...base, shape: clean }), /Shape check/);
});
