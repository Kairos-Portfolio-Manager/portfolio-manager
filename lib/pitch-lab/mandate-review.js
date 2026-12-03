/**
 * Mandate Review — turns the Pitch Lab statistical report into SUGGESTED
 * changes to the mandate weights. Suggestions only. Nothing here creates a
 * proposal, modifies the mandate config, writes to the ledger, or calls a
 * broker. Fail-closed: a missing or malformed report field produces
 * "unavailable" for that item, never a fabricated value.
 *
 * Pure: no I/O, no model calls, no DB imports.
 *
 * Two layers, both suggestions only:
 *   metrics[]      the original per-metric verdicts (raw metric values, across horizons)
 *   adjustments    a sized change in bps for each of the nine mandate metrics, decided
 *                  by the weekly matrix's aggregate (mandate-adjustments.js), plus the
 *                  matrix itself (`weeklyMatrix`) so the website can show the weeks
 */
import { buildMandateAdjustments } from "./mandate-adjustments.js";
import { buildReviewSummary, conclusionText, shortMetricName } from "./review-summary.js";
import { shapeSuggestion } from "./shape-check.js";
import { buildMetricCandidates } from "./metric-candidates.js";
import { trimWeeklyMatrix } from "./weekly-matrix.js";

/** The review's shape block: one row per metric, suggestions only where the shape is clear. */
export function summarizeShapes(matrix, horizonDays) {
  const horizon = matrix?.horizons?.find((h) => h.horizonDays === horizonDays) ?? matrix?.horizons?.[0] ?? null;
  if (!horizon) return null;
  const others = (matrix?.horizons ?? []).filter((h) => h !== horizon);
  const rows = (horizon.metrics ?? []).map((m) => {
    // A direction or sweet-spot finding must agree at another holding period when one has
    // enough data; with none checked yet it stands, marked as resting on one period.
    const elsewhere = others.map((h) => h.metrics?.find((x) => x.id === m.id)?.shape).filter((sh) => sh?.status === "checked");
    const notable = m.shape?.shape === "falling" || m.shape?.shape === "sweet_spot";
    const confirmed = !notable || !elsewhere.length || elsewhere.some((sh) => sh.shape === m.shape.shape);
    const name = shortMetricName(m.id, m.label);
    const suggestion = confirmed ? shapeSuggestion(name, m.shape, { metricId: m.id, basis: m.basis }) : null;
    return {
      metricId: m.id,
      label: name,
      group: m.group ?? "mandate",
      basis: m.basis,
      status: m.shape?.status ?? "not_checked",
      shape: m.shape?.shape ?? null,
      suggestion: suggestion && notable && !elsewhere.length ? `${suggestion} (Seen at ${horizon.horizonDays} days only so far.)` : suggestion,
      unconfirmed: notable && !confirmed,
      bandNote: m.bands?.note ? `${name}: ${m.bands.note}` : null,
    };
  });
  return {
    horizonDays: horizon.horizonDays,
    checked: rows.filter((r) => r.status === "checked").length,
    notEnoughData: rows.filter((r) => r.status === "not_enough_data").length,
    findings: rows.filter((r) => r.suggestion || r.bandNote),
    rows,
  };
}

export const MANDATE_REVIEW_SCHEMA_VERSION = "pitch-lab.mandate-review.v1";
export const REQUIRED_REPORT_SCHEMA = "pitch-lab.report.v3";

// How many week columns a stored review keeps (the aggregate still covers every week).
export const REVIEW_MATRIX_WEEKS = 26;

// Thresholds for promoting a finding from "watch" to "recommended".
const MIN_HORIZONS_FOR_RECOMMENDED = 2;

// The FDR threshold the analysis already uses for metric verdicts.
const FDR_THRESHOLD = 0.10;

const CAVEATS = Object.freeze([
  "SPY-only benchmark: a sector rally can inflate a metric's apparent predictive value even when the finding is genuine. Sector-relative grading is a future improvement.",
  "10 bps per-side cost assumption: actual slippage and market impact vary. Metrics that look marginal here may flip at higher realized costs.",
  "Consensus and 13F metrics (revBeat, estimateRevisions, instOwnershipDir, thirteenF) are currently missing from most Pitch Lab pitches because the pipeline does not yet hand them to Pitch Lab. Coverage gaps are shown in dataCoverage.",
  "Shadow and paper evidence does not prove TRUST execution. These findings reflect the agent's research judgment on paper pitches, not live trade outcomes against a real execution record (see portfolio-master-plan.md §10).",
  "Conviction moved from a 1-5 to a 1-10 scale (pitch v3). Conviction findings use only 1-10 pitches, so they restart from zero; older pitches still count toward every metric and Mandate Score finding.",
  "Mandate weights are one policy lever. Peer set quality, feature coverage, and model calibration all affect outcomes independently of how the mandate is tuned.",
]);

/** Extract flat { metricId → { points, higherIsBetter } } from AGENT_SCORING[agentId]. */
function flattenMandateWeights(agentScoring) {
  const out = {};
  for (const cat of Object.values(agentScoring?.categories ?? {})) {
    for (const [id, spec] of Object.entries(cat?.metrics ?? {})) {
      out[id] = { points: spec.points ?? null, higherIsBetter: spec.higherIsBetter ?? true };
    }
  }
  return out;
}

/**
 * The exact weights this review was computed against, so a reader can tell which
 * mandate a suggestion is relative to. `fingerprint` changes whenever any weight does.
 */
function mandateWeightsStamp(agentScoring) {
  const points = {};
  for (const [categoryId, category] of Object.entries(agentScoring?.categories ?? {})) {
    for (const [metricId, spec] of Object.entries(category?.metrics ?? {})) points[metricId] = { category: categoryId, points: spec?.points ?? null };
  }
  const fingerprint = Object.entries(points).map(([id, w]) => `${w.category}.${id}=${w.points}`).join("|");
  return { mandateId: agentScoring?.mandateId ?? null, fingerprint, points };
}

/** Safely read a nested value; returns undefined on any null/missing step. */
function dig(obj, ...keys) {
  let cur = obj;
  for (const key of keys) {
    if (cur == null) return undefined;
    cur = cur[key];
  }
  return cur;
}

function isFiniteNum(v) {
  return typeof v === "number" && Number.isFinite(v);
}

/**
 * Given the verdict label and whether the mandate expects higher-is-better,
 * derive a suggested direction for the mandate weight:
 *   positive + higherIsBetter     → "more"   (data confirms the metric's direction)
 *   negative + !higherIsBetter    → "more"   (lower raw value went with better returns, consistent)
 *   positive + !higherIsBetter    → "review_direction"  (data contradicts expected direction)
 *   negative + higherIsBetter     → "review_direction"  (data contradicts expected direction)
 */
function suggestedDirection(verdictLabel, higherIsBetter) {
  if (verdictLabel === "positive") return higherIsBetter ? "more" : "review_direction";
  if (verdictLabel === "negative") return higherIsBetter ? "review_direction" : "more";
  return null;
}

/**
 * Summarize a metric's evidence across horizons.
 * A horizon contributes only when it has a clear verdict (positive/negative)
 * AND q-value ≤ FDR_THRESHOLD.
 */
function buildMetricEvidence(metricBlocks) {
  // metricBlocks: array of { horizonDays, block } where block is one entry from horizon.metrics[]
  return metricBlocks.map(({ horizonDays, block }) => ({
    horizonDays,
    verdict: dig(block, "verdict", "label") ?? "unavailable",
    n: dig(block, "coverage", "present") ?? null,
    clusters: block?.clusters ?? null,
    spearman: {
      rho: dig(block, "spearman", "rho") ?? null,
      ci95: dig(block, "spearman", "ci95") ?? null,
    },
    excessReturnPerSd: {
      estimate: dig(block, "excessReturnPerSd", "estimate") ?? null,
      ci95: dig(block, "excessReturnPerSd", "ci95") ?? null,
      qValue: dig(block, "excessReturnPerSd", "qValue") ?? null,
    },
  }));
}

/**
 * Confidence from the verdict labels of the significant horizons. Horizons must
 * agree: two significant horizons pointing opposite ways are conflicting
 * evidence, never a recommendation. Fail-closed: a conflict yields "no_change".
 */
function summarizeDirections(labels) {
  const positive = labels.filter((l) => l === "positive").length;
  const negative = labels.filter((l) => l === "negative").length;
  if (positive && negative) return { confidenceLabel: "no_change", verdict: null, conflict: true };
  const agreeing = positive || negative;
  const verdict = positive ? "positive" : negative ? "negative" : null;
  if (agreeing >= MIN_HORIZONS_FOR_RECOMMENDED) return { confidenceLabel: "recommended", verdict, conflict: false };
  if (agreeing === 1) return { confidenceLabel: "watch", verdict, conflict: false };
  return { confidenceLabel: "no_change", verdict: null, conflict: false };
}

const KNOWN_VERDICT_LABELS = new Set(["positive", "negative", "inconclusive", "insufficient_data"]);

/**
 * A metric block is usable evidence only if it carries a known verdict label and,
 * for a positive/negative verdict, a finite q-value. Anything else is malformed
 * and must not be read as "no effect".
 */
function isWellFormedBlock(block) {
  const label = dig(block, "verdict", "label");
  if (!KNOWN_VERDICT_LABELS.has(label)) return false;
  if (label === "positive" || label === "negative") return isFiniteNum(dig(block, "excessReturnPerSd", "qValue"));
  return true;
}

/** US Eastern calendar date (YYYY-MM-DD) of an instant: the review's idempotency period.
 *  Weekly since 2026-11-14 — the period is the day the scheduler runs it (a Saturday until
 *  the review moved to the week's last trading day). Rows stored before then carry a
 *  calendar month (YYYY-MM). */
export function reviewPeriod(now) {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" })
    .formatToParts(new Date(now));
  const pick = (type) => parts.find((p) => p.type === type)?.value;
  return `${pick("year")}-${pick("month")}-${pick("day")}`;
}

function convictionSummary(horizons) {
  const blocks = horizons.map((h) => ({ horizonDays: h.horizonDays, conviction: h.conviction }));
  const significantLabels = blocks
    .map((b) => dig(b, "conviction", "verdict", "label"))
    .filter((verdict) => verdict === "positive" || verdict === "negative");
  const { confidenceLabel, verdict } = summarizeDirections(significantLabels);
  const overallLabel = verdict ?? "inconclusive";
  return {
    scale: horizons.find((h) => isFiniteNum(h?.conviction?.scale))?.conviction.scale ?? null,
    overallVerdict: overallLabel,
    confidenceLabel,
    horizons: blocks.map(({ horizonDays, conviction }) => ({
      horizonDays,
      verdict: dig(conviction, "verdict", "label") ?? "unavailable",
      n: conviction?.n ?? null,
      clusters: conviction?.clusters ?? null,
      spearman: {
        rho: dig(conviction, "spearman", "rho") ?? null,
        ci95: dig(conviction, "spearman", "ci95") ?? null,
      },
      excessReturnPerPoint: {
        estimate: dig(conviction, "excessReturnPerPoint", "estimate") ?? null,
        ci95: dig(conviction, "excessReturnPerPoint", "ci95") ?? null,
        pValue: dig(conviction, "excessReturnPerPoint", "pValue") ?? null,
      },
    })),
  };
}

/**
 * Does the composite Mandate Score /10 go with better results? Same evidence rule
 * as a metric (significant at q ≤ FDR, horizons must agree), but there is no weight
 * to move: it reports whether the mandate as a whole is ranking pitches usefully.
 */
function mandateScoreSummary(horizons) {
  const blocks = horizons
    .map((h) => (h?.mandateScore ? { horizonDays: h.horizonDays, block: h.mandateScore } : null))
    .filter(Boolean);
  if (!blocks.length) return null;
  const significantLabels = blocks
    .filter(({ block }) => isWellFormedBlock(block) && dig(block, "excessReturnPerSd", "qValue") <= FDR_THRESHOLD)
    .map(({ block }) => dig(block, "verdict", "label"))
    .filter((verdict) => verdict === "positive" || verdict === "negative");
  const { confidenceLabel, verdict } = summarizeDirections(significantLabels);
  return {
    overallVerdict: verdict ?? "inconclusive",
    confidenceLabel,
    evidence: { horizons: buildMetricEvidence(blocks) },
  };
}

/**
 * Generate a Mandate Review from a Pitch Lab report and the agent's scoring config.
 *
 * @param {object} report     Return value of analyzePitchLab(); must have schemaVersion "pitch-lab.report.v3".
 * @param {object} agentScoring  The agent's entry from config/scoring/mandate-v2.js AGENT_SCORING
 *                               (e.g. AGENT_SCORING["agent-1"]). Passed as a parameter so this
 *                               module never imports the config file.
 * @param {{ now?: Date, agentId?: string }} options
 * @returns {object} MandateReview
 */
export function generateMandateReview(report, agentScoring, { now = new Date(), agentId = "agent-1" } = {}) {
  if (!report || typeof report !== "object") throw new TypeError("generateMandateReview: report must be an object");
  if (report.schemaVersion !== REQUIRED_REPORT_SCHEMA) {
    throw new TypeError(`generateMandateReview: expected report schemaVersion "${REQUIRED_REPORT_SCHEMA}", got "${report.schemaVersion}"`);
  }

  const generatedAt = new Date(now).toISOString();
  const period = reviewPeriod(now);
  const weights = flattenMandateWeights(agentScoring);

  // Find the "all" period — the basis for the review.
  const allPeriod = Array.isArray(report.periods)
    ? report.periods.find((p) => p?.id === "all")
    : null;

  const horizons = allPeriod?.horizons ?? [];

  // Data gate: the first (shortest) horizon's graded count and independent weeks across
  // ALL graded pitches. Not the conviction block: that covers one conviction scale only.
  const firstHorizon = horizons[0];
  const totalGraded = isFiniteNum(firstHorizon?.graded) ? firstHorizon.graded : 0;
  const totalClusters = isFiniteNum(firstHorizon?.clusters) ? firstHorizon.clusters : 0;
  const minSample = report.options?.minSample ?? 30;
  const minClusters = report.options?.minClusters ?? 8;

  // No gate: the review runs and sizes suggestions every week from week 1 (Sam C, 2026-11-23).
  // Below the sample minimums the evidence is labelled "early" and the moves stay small.
  const sample = {
    stage: totalGraded >= minSample && totalClusters >= minClusters ? "established" : "early",
    gradedPitches: totalGraded,
    independentWeeks: totalClusters,
    minPitches: minSample,
    minWeeks: minClusters,
    morePitches: Math.max(0, minSample - totalGraded),
    moreWeeks: Math.max(0, minClusters - totalClusters),
    peerCoverageGaps: buildCoverageGaps(report.dataCoverage),
  };

  // Build per-metric assessments across all horizons.
  // We look at every metric id present in the "all" period, plus every mandate metric.
  const seenMetricIds = new Set();
  for (const h of horizons) {
    for (const m of h.metrics ?? []) {
      if (m?.id) seenMetricIds.add(m.id);
    }
  }
  // Always include all mandate metric ids so weights show even when data is missing.
  for (const id of Object.keys(weights)) seenMetricIds.add(id);

  const metricReviews = [...seenMetricIds].map((metricId) => {
    const mandateWeight = weights[metricId] ?? null;
    // Collect this metric's block from each horizon.
    const metricBlocks = horizons
      .map((h) => {
        const block = (h.metrics ?? []).find((m) => m?.id === metricId);
        return block ? { horizonDays: h.horizonDays, block } : null;
      })
      .filter(Boolean);

    if (!metricBlocks.length) {
      return {
        metricId,
        label: null,
        currentPoints: mandateWeight?.points ?? null,
        higherIsBetter: mandateWeight?.higherIsBetter ?? null,
        confidenceLabel: "unavailable",
        suggestedDirection: null,
        evidence: { horizons: [] },
      };
    }

    const label = metricBlocks[0]?.block?.label ?? null;

    // Malformed blocks are not evidence of "no effect". With no usable block the
    // metric is unavailable; otherwise only usable blocks can drive a suggestion.
    const usableBlocks = metricBlocks.filter(({ block }) => isWellFormedBlock(block));
    if (!usableBlocks.length) {
      return {
        metricId,
        label,
        currentPoints: mandateWeight?.points ?? null,
        higherIsBetter: mandateWeight?.higherIsBetter ?? null,
        confidenceLabel: "unavailable",
        suggestedDirection: null,
        evidence: { horizons: buildMetricEvidence(metricBlocks) },
      };
    }

    // Horizons with a significant finding (clear verdict + q ≤ FDR). Opposite
    // directions across horizons are a conflict, not a recommendation.
    const significantLabels = usableBlocks
      .filter(({ block }) => dig(block, "excessReturnPerSd", "qValue") <= FDR_THRESHOLD)
      .map(({ block }) => dig(block, "verdict", "label"))
      .filter((verdict) => verdict === "positive" || verdict === "negative");
    const { confidenceLabel, verdict, conflict } = summarizeDirections(significantLabels);
    const direction = verdict ? suggestedDirection(verdict, mandateWeight?.higherIsBetter ?? true) : null;

    return {
      metricId,
      label,
      currentPoints: mandateWeight?.points ?? null,
      higherIsBetter: mandateWeight?.higherIsBetter ?? null,
      confidenceLabel,
      suggestedDirection: direction,
      ...(conflict ? { directionConflict: true } : {}),
      evidence: { horizons: buildMetricEvidence(metricBlocks) },
    };
  });

  // Sized weight changes from the weekly matrix. Null when the report carries no matrix
  // (an older or hand-built report): no table is better than a guessed one.
  const adjustments = buildMandateAdjustments(report.weeklyMatrix ?? null, agentScoring);
  const hasSuggestions = metricReviews.some((m) => m.confidenceLabel === "recommended" || m.confidenceLabel === "watch")
    || Boolean(adjustments?.rows.some((row) => row.direction === "more" || row.direction === "less"));

  const review = {
    schemaVersion: MANDATE_REVIEW_SCHEMA_VERSION,
    generatedAt,
    period,
    agentId,
    status: hasSuggestions ? "has_suggestions" : "no_suggestions",
    gradedPitches: totalGraded,
    independentWeeks: totalClusters,
    sample,
    conviction: convictionSummary(horizons),
    mandateScore: mandateScoreSummary(horizons),
    metrics: metricReviews,
    adjustments,
    // Soft ideas about the metric list itself (add / remove). Empty lists are normal.
    metricCandidates: buildMetricCandidates(report, agentScoring),
    // Estimate revisions: does Yahoo's own 30-day change match the one we measure? Never scored.
    vendorRevisionShadow: report.vendorRevisionShadow ?? null,
    mandateWeights: mandateWeightsStamp(agentScoring),
    weeklyMatrix: trimWeeklyMatrix(report.weeklyMatrix ?? null, REVIEW_MATRIX_WEEKS),
    dataCoverage: report.dataCoverage ?? null,
    caveats: [...CAVEATS],
  };
  // Shape check (scale, not weight): direction flips and sweet spots, from the primary holding period.
  review.shape = summarizeShapes(review.weeklyMatrix, review.adjustments?.horizonDays ?? 10);
  // Top line in plain words, and the paste-ready conclusion (summary + exact changes).
  review.summary = buildReviewSummary(review);
  review.conclusion = conclusionText(review);
  return review;
}

/** Build peer coverage gap list from the report's dataCoverage block. */
function buildCoverageGaps(dataCoverage) {
  if (!dataCoverage || typeof dataCoverage !== "object") return [];
  const gaps = [];
  for (const [metricId, statusCounts] of Object.entries(dataCoverage.peerRankStatus ?? {})) {
    const ranked = statusCounts?.ranked ?? 0;
    const total = (dataCoverage?.pitches ?? 0);
    if (total > 0 && ranked / total < 0.5) {
      gaps.push({ metricId, rankedShare: statusCounts.rankedShare });
    }
  }
  return gaps;
}
