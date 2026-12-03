/**
 * The top line of the weekly Mandate Review: a few short, plain sentences saying what to change
 * and why, built only from the review's own numbers (no model text). Also the paste-ready
 * conclusion: those sentences plus the exact weight changes, for pasting into Claude to make a
 * reviewed code change. Nothing here changes the mandate.
 *
 * Pure.
 */

const SHORT_NAMES = Object.freeze({
  revBeat: "Revenue beat",
  revGrowth: "Revenue growth",
  epsTrajectory: "EPS growth",
  estimateRevisions: "Estimate revisions",
  marginTrend: "Gross margin trend",
  peerValuation: "Forward P/E",
  balanceSheet: "Balance sheet",
  instOwnershipDir: "Institutional ownership",
  thirteenF: "13F buying",
  momentum1m: "1-month momentum",
  momentum3m: "3-month momentum",
  atrBelow20dHigh: "Distance below 20-day high",
  priceVs200dma: "Price vs 200-day average",
  rsi14: "RSI",
  relativeVolume: "Volume vs average",
  operatingMargin: "Operating margin",
  fcfYield: "Free-cash-flow yield",
  daysToEarnings: "Days to earnings",
});
export const shortMetricName = (id, label = null) => SHORT_NAMES[id] ?? label ?? id;

const FLAT = 0.05;

/** "Early evidence: 3 of 8 weeks, 20 of 30 pitches." — only the minimums not yet met. */
export function earlyNote(sample) {
  const parts = [];
  if (sample.independentWeeks < sample.minWeeks) parts.push(`${sample.independentWeeks} of ${sample.minWeeks} weeks`);
  if (sample.gradedPitches < sample.minPitches) parts.push(`${sample.gradedPitches} of ${sample.minPitches} pitches`);
  return `Early evidence: ${parts.join(", ") || "below the minimums"}.`;
}
const signed = (rho) => `${rho > 0 ? "+" : ""}${rho.toFixed(2)}`;
const points = (bps) => `${bps > 0 ? "+" : ""}${Number((bps / 100).toFixed(2))} pts`;

/** "better at 10 days (+0.21)" / "flat at 20 days (+0.02)" / null. */
function horizonPhrase(rho, days) {
  if (rho == null || !Number.isFinite(rho)) return null;
  const word = Math.abs(rho) < FLAT ? "flat" : rho > 0 ? "better" : "worse";
  return `${word} at ${days} days (${signed(rho)})`;
}

/** The metric's aggregate correlation at every holding period in the matrix, primary first. */
function horizonsFor(matrix, metricId, primaryDays) {
  return (matrix?.horizons ?? [])
    .map((h) => ({ days: h.horizonDays, rho: h.metrics?.find((m) => m.id === metricId)?.aggregate?.rho ?? null }))
    .filter((h) => h.rho != null && Number.isFinite(h.rho))
    .sort((a, b) => (a.days === primaryDays ? -1 : b.days === primaryDays ? 1 : a.days - b.days));
}

function sentenceFor(row, adjustments, matrix) {
  const name = shortMetricName(row.metricId, row.label);
  const phrases = horizonsFor(matrix, row.metricId, adjustments.horizonDays).map((h) => horizonPhrase(h.rho, h.days)).filter(Boolean);
  const evidence = phrases.length ? phrases.join(", ") : "no returns data yet";
  const change = points(row.changeBps);
  if (row.basis === "forced_weekly_tilt") {
    const other = shortMetricName(row.forcedAgainst, adjustments.rows.find((r) => r.metricId === row.forcedAgainst)?.label);
    return `${name} looks ${row.direction === "more" ? "underweighted" : "overweighted"} next to ${other}: ${evidence}. ${change}, weekly tilt.`;
  }
  if (row.basis === "tracked_tilt" || (row.category === "E" && row.direction === "more")) {
    const donor = shortMetricName(row.fundedBy, adjustments.rows.find((r) => r.metricId === row.fundedBy)?.label);
    return `${name} (tracked, 0 pts today) earns weight: ${evidence}. ${change}, taken from ${donor}${row.basis === "tracked_tilt" ? ", weekly tilt" : ""}.`;
  }
  if (row.basis === "funds_tracked_metric") {
    const to = shortMetricName(row.fundsMetric, adjustments.rows.find((r) => r.metricId === row.fundsMetric)?.label);
    return `${name} is the weakest weighted metric: ${evidence}. ${change}, moved to ${to}.`;
  }
  if (row.basis === "aggregate_positive") return `${name} is underweighted: ${evidence}. ${change}.`;
  if (row.basis === "aggregate_negative") return `${name} is overweighted and may work backwards: ${evidence}. ${change}.`;
  if (row.basis === "weaker_than_other_metrics") return `${name} is the weakest metric: ${evidence}. ${change}.`;
  if (row.direction === "offset") return `${name} ${change} to keep its category total.`;
  return `${name} ${change}.`;
}

/**
 * @param {object} review  a generated review (adjustments, weeklyMatrix, sample)
 * @returns {{ headline: string, lines: string[] }}
 */
export function buildReviewSummary(review, { maxLines = 5 } = {}) {
  const adjustments = review?.adjustments;
  const stage = review?.sample?.stage === "early" ? ` ${earlyNote(review.sample)}` : "";
  if (!adjustments?.rows?.length) return { headline: `No weight changes this week: no results to read yet.${stage}`, lines: [] };
  const moved = adjustments.rows.filter((row) => row.changeBps !== 0);
  const up = moved.filter((row) => row.changeBps > 0).length;
  const down = moved.filter((row) => row.changeBps < 0).length;
  const same = adjustments.rows.length - moved.length;
  const headline = moved.length
    ? `This week: ${up} metric${up === 1 ? "" : "s"} up, ${down} down, ${same} unchanged.${stage}`
    : `No weight changes this week: no metric stands out yet.${stage}`;
  // Real moves first (not offsets), biggest first.
  // A tracked metric earning weight is always mentioned; then real moves (not offsets), biggest first.
  const isTrackedGain = (row) => row.category === "E" && row.changeBps > 0;
  const ranked = [...moved].sort((a, b) => isTrackedGain(b) - isTrackedGain(a) || (a.direction === "offset") - (b.direction === "offset") || Math.abs(b.changeBps) - Math.abs(a.changeBps));
  return { headline, lines: ranked.slice(0, maxLines).map((row) => sentenceFor(row, adjustments, review.weeklyMatrix)) };
}

/**
 * The paste-ready conclusion: plain summary, then the exact changes. Paste it into Claude to make
 * a reviewed commit to config/scoring/mandate-v2.js. Never applied automatically.
 */
export function conclusionText(review) {
  const summary = review?.summary ?? buildReviewSummary(review);
  const rows = (review?.adjustments?.rows ?? []).filter((row) => row.changeBps !== 0);
  const pts = (bps) => String(Number((bps / 100).toFixed(2)));
  const lines = [
    `Mandate Review ${review?.period ?? ""} — conclusion (suggestions only; nothing has been changed)`,
    summary.headline,
    ...summary.lines.map((line) => `- ${line}`),
  ];
  const shapeLines = (review?.shape?.findings ?? []).flatMap((f) => [f.suggestion, f.bandNote ? `${f.bandNote}.` : null].filter(Boolean));
  const shapeBlock = shapeLines.length
    ? ["", "Shape check (how a metric is scored, not how much it counts; each is a mandate change needing your approval):", ...shapeLines.map((line) => `- ${line}`)]
    : [];
  if (!rows.length) return [...lines, "", "No weight change to make this week.", ...shapeBlock].join("\n");
  lines.push(
    "",
    `Please change these Agent One mandate weights in config/scoring/mandate-v2.js (AGENT_SCORING["${review?.agentId ?? "agent-1"}"]), points out of 100:`,
    ...rows.map((row) => `- ${row.metricId} (category ${row.category}): ${pts(row.currentBps)} -> ${pts(row.suggestedBps)}`),
    ...(rows.some((row) => row.category === "E" && row.changeBps > 0) ? [
      "",
      "Note: a category E metric is tracked at 0 weight in TRACKED_METRICS. Giving it points means moving it into AGENT_SCORING (category E) AND first adding live scorer support for it in lib/mandate-score.js (an evidence binding plus absolute bands for thin peers): without that it would score as missing. Draft the bands, show them to me for approval, then make the change.",
    ] : []),
    "",
    `These are relative to the weights the review read: ${review?.mandateWeights?.fingerprint ?? "unknown"}. If the file differs, stop and tell me.`,
    ...shapeBlock,
    "",
    "Keep the 100-point total and every category total except where a cross-category move above says otherwise; run npm test. This is a scoring-weight change: ship it as a declared research release (docs/roadmaps/portfolio-master-plan.md, R1) and restart pitch-lab after deploy.",
  );
  return lines.join("\n");
}
