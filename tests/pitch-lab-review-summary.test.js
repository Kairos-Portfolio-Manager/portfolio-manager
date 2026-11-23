import { test } from "node:test";
import assert from "node:assert/strict";
import { inflateSync } from "node:zlib";

import { buildReviewSummary, conclusionText, earlyNote, shortMetricName } from "../lib/pitch-lab/review-summary.js";
import { encodePng, renderWeightChartPng, weightChartBars } from "../lib/pitch-lab/weight-chart.js";

const row = (metricId, category, currentBps, changeBps, extra = {}) => ({
  metricId, label: `Label ${metricId}`, category, currentBps, changeBps, suggestedBps: currentBps + changeBps,
  direction: changeBps > 0 ? "more" : changeBps < 0 ? "less" : "no_change", confidenceLabel: "no_change", basis: "no_clear_effect", evidence: {}, ...extra,
});
const matrixWith = (rhos) => ({
  horizons: Object.entries(rhos).map(([days, byId]) => ({ horizonDays: Number(days), metrics: Object.entries(byId).map(([id, rho]) => ({ id, aggregate: { rho } })) })),
});
const review = {
  period: "2026-11-24", agentId: "agent-1",
  sample: { stage: "early", independentWeeks: 3, minWeeks: 8, gradedPitches: 120, minPitches: 30 },
  mandateWeights: { fingerprint: "A.revBeat=10|A.revGrowth=15" },
  weeklyMatrix: matrixWith({ 10: { revBeat: -0.18, revGrowth: 0.21 }, 20: { revBeat: 0.02, revGrowth: 0.12 }, 5: { revBeat: -0.09 } }),
  adjustments: { horizonDays: 10, rows: [
    row("revBeat", "A", 1000, -50, { basis: "forced_weekly_tilt", confidenceLabel: "tilt", forcedAgainst: "revGrowth" }),
    row("revGrowth", "A", 1500, 50, { basis: "forced_weekly_tilt", confidenceLabel: "tilt", forcedAgainst: "revBeat" }),
    row("marginTrend", "C", 1200, 0),
  ] },
};

test("the top line says what moves and why, in plain words, from the review's own numbers", () => {
  const summary = buildReviewSummary(review);
  assert.equal(summary.headline, "This week: 1 metric up, 1 down, 1 unchanged. Early evidence: 3 of 8 weeks.");
  assert.deepEqual(summary.lines, [
    "Revenue beat looks overweighted next to Revenue growth: worse at 10 days (-0.18), worse at 5 days (-0.09), flat at 20 days (+0.02). -0.5 pts, weekly tilt.",
    "Revenue growth looks underweighted next to Revenue beat: better at 10 days (+0.21), better at 20 days (+0.12). +0.5 pts, weekly tilt.",
  ]);
  const significant = buildReviewSummary({ ...review, sample: { stage: "established" }, adjustments: { horizonDays: 10, rows: [row("revGrowth", "A", 1500, 100, { basis: "aggregate_positive" }), row("revBeat", "A", 1000, -100, { direction: "offset", basis: "offset" })] } });
  assert.equal(significant.lines[0], "Revenue growth is underweighted: better at 10 days (+0.21), better at 20 days (+0.12). +1 pts.");
  assert.equal(significant.lines[1], "Revenue beat -1 pts to keep its category total.");
  assert.doesNotMatch(significant.headline, /Early/);
  assert.equal(buildReviewSummary({ ...review, adjustments: { horizonDays: 10, rows: [row("revBeat", "A", 1000, 0)] } }).headline, "No weight changes this week: no metric stands out yet. Early evidence: 3 of 8 weeks.");
  assert.match(buildReviewSummary({ adjustments: null }).headline, /no results to read yet/);
  assert.equal(earlyNote({ independentWeeks: 2, minWeeks: 8, gradedPitches: 20, minPitches: 30 }), "Early evidence: 2 of 8 weeks, 20 of 30 pitches.");
  assert.equal(shortMetricName("epsTrajectory"), "EPS growth");
});

test("the conclusion is ready to paste into Claude: summary, exact changes, guard rails", () => {
  const text = conclusionText(review);
  assert.match(text, /^Mandate Review 2026-11-24 — conclusion \(suggestions only; nothing has been changed\)\nThis week: 1 metric up/);
  assert.match(text, /- revBeat \(category A\): 10 -> 9\.5\n- revGrowth \(category A\): 15 -> 15\.5/);
  assert.match(text, /A\.revBeat=10\|A\.revGrowth=15\. If the file differs, stop and tell me\./);
  assert.match(text, /declared research release/);
  assert.doesNotMatch(text, /marginTrend/, "unchanged metrics are not listed");
  assert.match(conclusionText({ ...review, adjustments: { horizonDays: 10, rows: [row("revBeat", "A", 1000, 0)] } }), /No weight change to make this week\./);
});

test("the chart's bars: blue kept, green added, red removed; kept + added sums to the proposed 100", () => {
  const bars = weightChartBars(review.adjustments);
  assert.deepEqual(bars.map((b) => [b.id, b.keptPct, b.addedPct, b.removedPct]), [["revBeat", 9.5, 0, 0.5], ["revGrowth", 15, 0.5, 0], ["marginTrend", 12, 0, 0]]);
  assert.equal(bars.reduce((s, b) => s + b.keptPct + b.addedPct, 0), bars.reduce((s, b) => s + b.suggestedPct, 0));
  assert.equal(bars.reduce((s, b) => s + b.keptPct + b.removedPct, 0), bars.reduce((s, b) => s + b.currentPct, 0));
  const png = renderWeightChartPng(review.adjustments);
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.equal(png.readUInt32BE(16), 1000);
  assert.equal(png.readUInt32BE(20), 560);
  assert.equal(renderWeightChartPng({ rows: [] }), null);
  // The encoder round-trips: one filter byte + RGB per row.
  const tiny = encodePng({ width: 2, height: 1, pixels: Buffer.from([255, 0, 0, 0, 0, 255]) });
  const idatAt = tiny.indexOf("IDAT");
  const length = tiny.readUInt32BE(idatAt - 4);
  assert.deepEqual([...inflateSync(tiny.subarray(idatAt + 4, idatAt + 4 + length))], [0, 255, 0, 0, 0, 0, 255]);
});
