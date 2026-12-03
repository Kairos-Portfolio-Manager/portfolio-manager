/**
 * Shape check — is a metric read on the right SCALE, not just weighted right?
 *
 * The weekly matrix's correlation answers "as the metric goes up, do returns vs SPY go up?". It
 * catches a metric that works backwards (a consistent negative), but averages a sweet spot away:
 * if stocks 1-2 ATRs below their 20-day high do best and both ends do worse, the correlation is
 * near zero although the metric is useful. So, per metric:
 *
 *   buckets   graded pitches split into five equal groups by the metric's value (low -> high,
 *             direction-adjusted like the matrix), with the mean excess return vs SPY of each
 *   shape     rising     the top group beats the bottom group, clearly: the scale is right
 *             falling    the bottom group beats the top group, clearly: the direction looks backwards
 *             sweet_spot a middle group beats both ends, clearly: a range matters, not "more"
 *             flat       nothing clear
 *             not_enough_data / not_checked (fixed-band scores have too many ties to split)
 *   "clearly" = the 99% interval of the difference (top fifth minus bottom fifth; for a sweet
 *             spot, the middle three fifths' average minus the two ends' average), measured
 *             week by week and combined with a t interval across entry weeks, excludes zero.
 *   bands     for mandate metrics read on peer percentile: mean return per mandate scoring band
 *             (top 10%, top 25%, top third, above median, bottom half), so a band threshold in the
 *             wrong place shows (e.g. top 25% doing as well as top 10%).
 *
 * Runs only inside the weekly review's analysis. Pure and cheap: a few passes over the pitches.
 * Suggestions are text for a person to judge, never applied: changing a direction or a band is a
 * mandate change.
 */
import { mean, round, spearman, tCritical, variance } from "./stats.js";

export const SHAPE_RULES = Object.freeze({
  buckets: 5,
  minPerBucket: 8, // fewer pitches per group than this: "not_enough_data"
  minWeeks: 3,
  // 18 metrics are checked at once, so one would look "clear" by luck at 95%; 99% plus a
  // second holding period agreeing (mandate-review.js) keeps false findings rare.
  level: 0.99,
  trendThreshold: 0.6, // bucket means must line up this well (Spearman) for rising / falling
  minBandSample: 20,
});

const MANDATE_BANDS = Object.freeze([
  { label: "top 10%", min: 0.9 }, { label: "top 25%", min: 0.75 }, { label: "top third", min: 0.6667 }, { label: "above median", min: 0.5 }, { label: "bottom half", min: 0 },
]);

/**
 * @param {object} series  { xs (direction-adjusted), ys (excess returns), weeks, basis }
 * @param {object} meta    { higherIsBetter } — to report value ranges in natural units
 */
export function checkShape(series, { higherIsBetter = true } = {}, rules = SHAPE_RULES) {
  const opts = { ...SHAPE_RULES, ...rules };
  if (series?.basis === "points_share") return { status: "not_checked", reason: "fixed-band score: too many ties to split into groups" };
  const n = series?.xs?.length ?? 0;
  const weekCount = new Set(series?.weeks ?? []).size;
  if (n < opts.buckets * opts.minPerBucket || weekCount < opts.minWeeks) {
    return { status: "not_enough_data", n, weeks: weekCount, needed: opts.buckets * opts.minPerBucket };
  }
  const natural = (x) => (higherIsBetter ? x : -x);
  const order = series.xs.map((x, i) => i).sort((a, b) => series.xs[a] - series.xs[b] || a - b);
  // Bucket edges on the direction-adjusted value, fixed from the full sample.
  const edges = Array.from({ length: opts.buckets - 1 }, (_, k) => series.xs[order[Math.floor(((k + 1) * n) / opts.buckets)]]);
  const bucketOf = (x) => { let b = 0; while (b < edges.length && x >= edges[b]) b += 1; return b; };
  const assign = series.xs.map(bucketOf);
  const means = (indexes) => {
    const sums = Array(opts.buckets).fill(0);
    const counts = Array(opts.buckets).fill(0);
    for (const i of indexes) { sums[assign[i]] += series.ys[i]; counts[assign[i]] += 1; }
    return sums.map((s, b) => (counts[b] ? s / counts[b] : null));
  };
  const all = series.xs.map((_, i) => i);
  const observed = means(all);
  if (observed.some((m) => m == null)) return { status: "not_enough_data", n, weeks: weekCount, needed: opts.buckets * opts.minPerBucket };
  const best = observed.indexOf(Math.max(...observed));
  const trend = spearman(observed.map((_, b) => b), observed);

  // Significance, week by week: each entry week gives its own top-minus-bottom (and middle-
  // minus-ends) difference from that week's pitches, with the bucket edges fixed from the full
  // sample. The interval is a t interval over those weekly differences: honest with only a
  // dozen weeks, where a bootstrap over so few weeks runs narrow and finds patterns in noise.
  const byWeek = new Map();
  series.weeks.forEach((week, i) => { if (!byWeek.has(week)) byWeek.set(week, []); byWeek.get(week).push(i); });
  const weekly = [...byWeek.values()].map(means);
  const tmbStat = (m) => (m[0] != null && m[opts.buckets - 1] != null ? m[opts.buckets - 1] - m[0] : null);
  const sweetStat = (m) => (m.every((v) => v != null) ? mean(m.slice(1, -1)) - mean([m[0], m[opts.buckets - 1]]) : null);
  const weeklyInterval = (statistic) => {
    const values = weekly.map(statistic).filter((v) => v != null);
    if (values.length < opts.minWeeks) return null;
    const avg = mean(values);
    const se = Math.sqrt(variance(values) / values.length);
    const half = tCritical(values.length - 1, 1 - opts.level) * se;
    return [avg - half, avg + half];
  };
  const tmbCi = weeklyInterval(tmbStat);
  const sweetCi = weeklyInterval(sweetStat);
  const topDiff = observed[opts.buckets - 1] - observed[0];

  let shape = "flat";
  if (best > 0 && best < opts.buckets - 1 && sweetCi && sweetCi[0] > 0) shape = "sweet_spot";
  else if (tmbCi && tmbCi[0] > 0 && trend >= opts.trendThreshold) shape = "rising";
  else if (tmbCi && tmbCi[1] < 0 && trend <= -opts.trendThreshold) shape = "falling";

  const buckets = observed.map((meanExcess, b) => {
    const members = all.filter((i) => assign[i] === b).map((i) => natural(series.xs[i]));
    return { bucket: b + 1, n: members.length, meanExcessReturn: round(meanExcess), low: round(Math.min(...members), 4), high: round(Math.max(...members), 4) };
  });
  return {
    status: "checked",
    shape,
    n,
    weeks: weekCount,
    trend: round(trend, 3),
    topMinusBottom: { difference: round(topDiff), ci: tmbCi ? [round(tmbCi[0]), round(tmbCi[1])] : null },
    sweetSpot: shape === "sweet_spot"
      ? { bucket: best + 1, low: buckets[best].low, high: buckets[best].high, difference: round(mean(observed.slice(1, -1)) - mean([observed[0], observed[opts.buckets - 1]])), ci: [round(sweetCi[0]), round(sweetCi[1])] }
      : null,
    buckets,
  };
}

/** Mean excess return per mandate scoring band, for metrics read on peer percentile. */
export function checkBands(series, rules = SHAPE_RULES) {
  const opts = { ...SHAPE_RULES, ...rules };
  if (series?.basis !== "peer_percentile") return null;
  const bands = MANDATE_BANDS.map((band) => ({ label: band.label, ys: [] }));
  series.xs.forEach((x, i) => {
    const at = MANDATE_BANDS.findIndex((band) => x >= band.min);
    bands[at === -1 ? bands.length - 1 : at].ys.push(series.ys[i]);
  });
  const out = bands.map((band) => ({ label: band.label, n: band.ys.length, meanExcessReturn: band.ys.length ? round(mean(band.ys)) : null }));
  // Flag only when the top-25% band CLEARLY beat the top-10% band (one-sided 1%, Welch), not
  // whenever it happened to edge it: two band means this close are a coin flip on noise.
  const [topYs, quarterYs] = [bands[0].ys, bands[1].ys];
  let note = null;
  if (topYs.length >= opts.minBandSample && quarterYs.length >= opts.minBandSample) {
    const diff = mean(quarterYs) - mean(topYs);
    const se = Math.sqrt(variance(quarterYs) / quarterYs.length + variance(topYs) / topYs.length);
    const crit = tCritical(Math.min(topYs.length, quarterYs.length) - 1, 2 * (1 - opts.level));
    if (se > 0 && diff - crit * se > 0) note = "its top-25% band clearly beat its top-10% band; the full-points threshold may be set too high";
  }
  return { bands: out, note };
}

const PERCENT_METRICS = new Set(["momentum1m", "momentum3m", "priceVs200dma", "operatingMargin", "fcfYield"]);
const UNITS = Object.freeze({ atrBelow20dHigh: " ATRs below the high", rsi14: " RSI", relativeVolume: "x average volume", daysToEarnings: " days to earnings" });

/** A metric value in plain units: peer percentiles as "80th pct", ratios as %, else with its unit. */
export function formatShapeValue(metricId, basis, value) {
  if (!Number.isFinite(value)) return "n/a";
  if (basis === "peer_percentile") {
    const n = Math.round(value * 100);
    const suffix = n % 100 >= 11 && n % 100 <= 13 ? "th" : ["th", "st", "nd", "rd"][n % 10] ?? "th";
    return `${n}${suffix} pct of peers`;
  }
  if (PERCENT_METRICS.has(metricId)) return `${(value * 100).toFixed(1)}%`;
  return `${Number(value.toFixed(Math.abs(value) < 10 ? 1 : 0))}${UNITS[metricId] ?? ""}`;
}

/** One plain sentence for a shape finding, or null when there is nothing to suggest. */
export function shapeSuggestion(name, check, { metricId = null, basis = null } = {}) {
  if (check?.status !== "checked") return null;
  const pct = (v) => `${v > 0 ? "+" : ""}${(v * 100).toFixed(1)}%`;
  const fmt = (v) => formatShapeValue(metricId, basis, v);
  if (check.shape === "falling") return `${name} looks backwards: its lowest fifth beat its highest by ${pct(-check.topMinusBottom.difference)} vs SPY. Consider flipping its direction.`;
  if (check.shape === "sweet_spot") {
    const s = check.sweetSpot;
    return `${name} has a sweet spot: the middle of its range beat both ends by ${pct(s.difference)} vs SPY; ${fmt(s.low)} to ${fmt(s.high)} did best. Consider scoring that range highest instead of "more is better".`;
  }
  return null;
}
