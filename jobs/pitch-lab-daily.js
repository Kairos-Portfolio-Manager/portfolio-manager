/**
 * Pitch Lab jobs — the real wiring for lib/pitch-lab/daily-runner.js and
 * grade-runner.js. Paper only: this file never creates a proposal, touches a
 * broker, or writes a pm:* production key. Canonical Pitch Lab evidence goes to
 * its dedicated append-only Postgres tables. Redis contact is limited to the
 * peer bridge, daily candidate catalog, Telegram dedupe markers, and one
 * namespaced website-report projection.
 *
 * Gated by PITCH_LAB_ENABLED=1 (default off). Run from pitch-lab-scheduler.js,
 * which is a separate PM2 process — deliberately NOT part of scheduler.js, so it
 * cannot change the Phase 0 safety clock or critical-job coverage.
 *
 * Env:
 *   PITCH_LAB_ENABLED=1         enable the jobs
 *   DATABASE_URL                required canonical Pitch Lab store
 *   PITCH_LAB_MODEL             model id (default claude-sonnet-5-5)
 *   PITCH_LAB_MAX_PITCHES       pitches per run (default 15)
 *   PITCH_LAB_MAX_USD           per-run spend cap (default 2.00)
 *   PITCH_LAB_PEER_REQUESTS=1   let pitches queue peer-coverage requests (bridge flag)
 */
import { SONNET_MODEL, effortFromEnv } from "../config/anthropic-models.js";
import "dotenv/config";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Anthropic from "@anthropic-ai/sdk";
import { createAnthropicMonthlyBudget } from "../lib/anthropic-monthly-budget.js";
import { estimateAnthropicRequestUpperBound, resolveAnthropicPricingVersion } from "../lib/anthropic-pricing.js";
import { recordAnthropicUsage } from "../lib/anthropic-usage.js";
import { etDateString, marketHolidayNameET } from "../lib/market-calendar.js";
import { getRedis, getUniverseCatalog } from "../lib/redis.js";
import { mandateVersionFor } from "../lib/research-version.js";
import { sendDocument, sendMessage, sendPhoto } from "../lib/telegram.js";
import { renderWeightChartPng } from "../lib/pitch-lab/weight-chart.js";
import { buildReviewExport } from "../lib/pitch-lab/review-export.js";
import { buildXlsx } from "../lib/pitch-lab/xlsx-writer.js";
import { fetchDailyBars } from "../lib/yahoo.js";
import { consensusForPitch, gatherCandidateData, peersForPitch, publishPitchLabReport, publishMandateReview } from "../lib/pitch-lab-peer-bridge.js";
import { publishPitchLabSnapshot } from "../lib/pitch-lab-snapshot-publisher.js";
import { publishMandateReviewHistory } from "../lib/pitch-lab-review-publisher.js";
import { analyzePitchLab } from "../lib/pitch-lab/analysis.js";
import { runDailyPitches } from "../lib/pitch-lab/daily-runner.js";
import { buildPitchLabSnapshot } from "../lib/pitch-lab/dashboard-snapshot.js";
import { gradeMaturedPitches } from "../lib/pitch-lab/grade-runner.js";
import { renderReportHtml } from "../lib/pitch-lab/render-html.js";
import { formatPitchLabDailyTelegram, formatPitchLabWeeklyTelegram, formatMandateReviewTelegram, splitTelegramMessage } from "../lib/pitch-lab/telegram.js";
import { generateMandateReview } from "../lib/pitch-lab/mandate-review.js";
import { writeReviewExport } from "../lib/pitch-lab/review-export-files.js";
import { DEFAULT_CONSENSUS_PLAN, planConsensusCollection } from "../lib/pitch-lab/consensus-plan.js";
import { rankedAgentOnePool } from "../lib/pitch-lab/selection.js";
import { consensusSnapshotRows } from "../lib/consensus-snapshot.js";
import { AGENT_SCORING } from "../config/scoring/mandate-v2.js";
import { defaultPitchLabDir } from "../lib/pitch-lab/store.js";
import { openPostgresPitchStore } from "../lib/pg/pitch-lab-store.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const AGENT_ID = "agent-1";
const DEFAULT_MODEL = SONNET_MODEL;
// Sonnet 5.5 always thinks and thinking counts against max_tokens; 1200 was sized for no thinking
// and would truncate (-> reply_truncated, pitch dropped). Worst case 6000 x $10/M = $0.06 output.
const MAX_REPLY_TOKENS = 6000;
const PITCH_EFFORT_DEFAULT = "medium";
const TELEGRAM_RETENTION_SECONDS = 45 * 24 * 60 * 60;
const TELEGRAM_CLAIM_SECONDS = 10 * 60;
const DAILY_RUN_RETENTION_SECONDS = 2 * 24 * 60 * 60;

export const pitchLabEnabled = (env = process.env) => env.PITCH_LAB_ENABLED?.trim() === "1";

const positive = (value, fallback) => {
  const n = Number(String(value ?? "").trim());
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

export async function sendTelegramOnce(key, message, { redis = getRedis(), send = sendMessage, log = console } = {}) {
  if (!redis) {
    await send(message);
    return true;
  }
  const claimed = await redis.set(key, "sending", { nx: true, ex: TELEGRAM_CLAIM_SECONDS });
  if (!claimed) return false;
  try {
    await send(message);
    let confirmationError = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await redis.set(key, new Date().toISOString(), { ex: TELEGRAM_RETENTION_SECONDS });
        confirmationError = null;
        break;
      } catch (error) {
        confirmationError = error;
      }
    }
    if (confirmationError) {
      // Delivery already happened. Keep the short-lived claim so an immediate
      // scheduler retry cannot duplicate the phone message, and do not turn a
      // Redis confirmation problem into a false job failure.
      log.warn(`[PitchLab] Telegram delivered but dedupe confirmation failed: ${confirmationError.message}`);
    }
    return true;
  } catch (error) {
    await redis.del(key).catch(() => {});
    throw error;
  }
}

const dailyRunKey = (date) => `pitchlab:run:daily:${date}`;

/**
 * Refresh the website snapshot. Presentation only: a failure here is logged loudly but
 * must never fail the daily cycle (the canonical evidence and the digest already succeeded).
 */
export async function refreshDashboardSnapshot({ pitches, outcomes, run = null, redis, now = () => new Date(), publish = publishPitchLabSnapshot, log = console } = {}) {
  try {
    const snapshot = buildPitchLabSnapshot({ pitches, outcomes, run, now: now() });
    const published = await publish(snapshot, { redis, now });
    if (!published) log.error("[PitchLab] dashboard snapshot was NOT published (Redis unavailable).");
    return published;
  } catch (error) {
    log.error(`[PitchLab] dashboard snapshot failed (non-fatal): ${error?.message ?? error}`);
    return false;
  }
}


function phoneSafeRunSummary(result) {
  return {
    status: result.status,
    date: result.date,
    selected: result.selected,
    pitched: result.pitched,
    failedCount: result.failed?.length ?? 0,
    shortfall: result.shortfall ?? 0,
  };
}

/** Agent One's identity + universe sections, read from the canonical mandate file. Fails closed if unreadable. */
export function loadMandateExcerpt(root = ROOT) {
  const text = readFileSync(path.join(root, "agent_mandates", "Agent_One_Mandate_v3.md"), "utf8");
  const start = text.indexOf("## 1. IDENTITY");
  const end = text.indexOf("## 2. POSITION IN THE SYSTEM");
  if (start < 0 || end <= start) throw new Error("Agent One mandate identity section not found — refusing to pitch without the mandate");
  return text.slice(start, end).trim();
}

function loadRiskLimits(root = ROOT) {
  return JSON.parse(readFileSync(path.join(root, "config", "agents", AGENT_ID, "risk-limits.json"), "utf8"));
}

/** One budgeted model call: authorise against the monthly ceiling, call, record usage, settle. No retries. */
export function createModelCaller({ client, monthlyBudget, model, env = process.env } = {}) {
  const anthropic = client ?? new Anthropic({ apiKey: env.ANTHROPIC_API_KEY?.trim(), maxRetries: 0 });
  return async function callModel({ ticker, system, prompt, remainingUsd = Infinity }) {
    const request = {
      model,
      max_tokens: MAX_REPLY_TOKENS,
      output_config: { effort: effortFromEnv(env, "PITCH_LAB_EFFORT", PITCH_EFFORT_DEFAULT) },
      system: [{ type: "text", text: system }],
      messages: [{ role: "user", content: prompt }],
    };
    const pricingVersion = resolveAnthropicPricingVersion({ env, at: new Date() });
    const requestBound = estimateAnthropicRequestUpperBound({ model, pricingVersion, request });
    if (Number.isFinite(remainingUsd) && requestBound.upperBoundUsd > remainingUsd + 1e-9) {
      const error = new Error(
        `Pitch Lab per-run cap has $${remainingUsd.toFixed(4)} left; the next call requires a $${requestBound.upperBoundUsd.toFixed(4)} upper-bound reservation.`,
      );
      error.code = "run_budget_exhausted";
      throw error;
    }
    const authorization = await monthlyBudget.authorizeCall({ role: "pitch_lab", model, request });
    let response;
    try {
      response = await anthropic.messages.create(request);
    } catch (error) {
      await monthlyBudget.settleProviderFailure?.(authorization, error);
      throw error;
    }
    const telemetry = await recordAnthropicUsage({
      role: "pitch_lab",
      agentId: AGENT_ID,
      ticker,
      model,
      stopReason: response.stop_reason,
      usage: response.usage,
      pricingVersion: authorization?.pricingVersion ?? null,
      now: authorization?.authorizedAt ? new Date(authorization.authorizedAt) : new Date(),
    });
    await monthlyBudget.settleCall(authorization, telemetry);
    if (response.stop_reason === "max_tokens") {
      const error = new Error("reply hit max_tokens — discarded (fail closed)");
      error.code = "reply_truncated";
      // The provider call was completed and billed even though the pitch is
      // unusable. Preserve that cost so the per-run cap accounts for it.
      error.costUsd = telemetry?.record?.estimatedCostUsd ?? 0;
      throw error;
    }
    return { text: response.content.find((block) => block.type === "text")?.text ?? "", costUsd: telemetry?.record?.estimatedCostUsd ?? 0 };
  };
}

export async function runPitchLabDaily({ env = process.env, now = () => new Date(), dryRun = false, ...overrides } = {}) {
  if (!pitchLabEnabled(env)) return { status: "disabled" };
  const holiday = marketHolidayNameET(now());
  if (holiday) {
    console.log(`[PitchLab] skipped — market holiday: ${holiday}`);
    return { status: "holiday" };
  }
  const model = env.PITCH_LAB_MODEL?.trim() || DEFAULT_MODEL;
  const monthlyBudget = overrides.monthlyBudget ?? createAnthropicMonthlyBudget({ now });
  const result = await runDailyPitches({
    now,
    dryRun,
    store: overrides.store ?? openPostgresPitchStore({ pool: overrides.pool }),
    getCatalog: overrides.getCatalog ?? getUniverseCatalog,
    riskLimits: loadRiskLimits(),
    gatherData: overrides.gatherData ?? gatherCandidateData,
    getPeers: overrides.getPeers ?? ((args) => peersForPitch(args)),
    getConsensus: overrides.getConsensus ?? ((args) => consensusForPitch(args)),
    callModel: overrides.callModel ?? createModelCaller({ monthlyBudget, model, env }),
    // Expected per-name drops stay in logs and the evening digest. The scheduler
    // itself still pages Telegram if the whole job throws.
    notify: overrides.notify ?? (async (message) => console.warn(`[PitchLab] ${message}`)),
    sleep: overrides.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
    mandateExcerpt: loadMandateExcerpt(),
    mandateVersion: `agent_one_v${mandateVersionFor(AGENT_ID)}`,
    model,
    size: 15,
    randomSlots: 5,
    maxPitches: Math.floor(positive(env.PITCH_LAB_MAX_PITCHES, 15)),
    maxUsd: positive(env.PITCH_LAB_MAX_USD, 2),
  });
  if (!dryRun) {
    const redis = overrides.redis ?? getRedis();
    if (!redis) throw new Error("Redis is required to record Pitch Lab daily completion and deliver its digest.");
    await redis.set(dailyRunKey(result.date), JSON.stringify(phoneSafeRunSummary(result)), { ex: DAILY_RUN_RETENTION_SECONDS });
  }
  return result;
}

export async function runPitchLabGrade({
  env = process.env,
  now = () => new Date(),
  store,
  pool,
  redis,
  send,
  grade = gradeMaturedPitches,
  fetchBars = fetchDailyBars,
  dailyRun,
} = {}) {
  if (!pitchLabEnabled(env)) return { status: "disabled" };
  const holiday = marketHolidayNameET(now());
  if (holiday) return { status: "holiday" };
  const date = etDateString(now());
  const cache = redis === undefined ? getRedis() : redis;
  if (!cache) {
    console.warn(`[PitchLab] ${date}: digest deferred because the daily completion marker is unavailable.`);
    return { status: "deferred", reason: "daily_completion_unavailable", date };
  }
  let run = dailyRun ?? null;
  if (!run) {
    try {
      const value = await cache.get(dailyRunKey(date));
      run = typeof value === "string" ? JSON.parse(value) : value;
    } catch (error) {
      console.warn(`[PitchLab] daily digest context was unavailable: ${error.message}`);
    }
  }
  if (!run) {
    console.log(`[PitchLab] ${date}: digest deferred until the daily pitch run completes.`);
    return { status: "deferred", reason: "daily_incomplete", date };
  }

  const canonical = store ?? openPostgresPitchStore({ pool });
  let result = { pending: 0, stored: 0, failedTickers: [] };
  let gradingError = null;
  try {
    result = await grade({ store: canonical, fetchBars, now });
  } catch (error) {
    gradingError = error;
    console.error(`[PitchLab] grading failed; today's pitch digest will still be sent: ${error.message}`);
  }
  const [pitches, outcomes] = await Promise.all([canonical.listPitches(), canonical.listOutcomes()]);
  const today = pitches.filter((pitch) => etDateString(new Date(pitch.pitchedAt)) === date);
  const maturedToday = outcomes.filter((row) => etDateString(new Date(row.gradedAt)) === date);
  await sendTelegramOnce(
    `pitchlab:telegram:daily:${date}`,
    formatPitchLabDailyTelegram({
      date,
      pitches: today,
      outcomes: maturedToday,
      run,
      failedTickers: result.failedTickers,
      gradingError,
    }),
    // A four-pitch walk-through can pass Telegram's length limit: send it in whole parts.
    { redis: cache, send: async (text) => { for (const part of splitTelegramMessage(text)) await (send ?? sendMessage)(part); } },
  );
  await refreshDashboardSnapshot({ pitches, outcomes, run, redis: cache, now });
  return { status: gradingError ? "partial" : "ok", ...result, gradingFailed: Boolean(gradingError), telegram: "daily_digest" };
}

export async function runPitchLabReport({ env = process.env, now = () => new Date(), store, pool, redis, send } = {}) {
  if (!pitchLabEnabled(env)) return { status: "disabled" };
  const dir = defaultPitchLabDir(env);
  const canonical = store ?? openPostgresPitchStore({ pool });
  const [pitchRows, outcomeRows] = [await canonical.listPitches(), await canonical.listOutcomes()];
  const report = analyzePitchLab({ pitches: pitchRows, outcomes: outcomeRows, now: now() });
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
  writeFileSync(path.join(dir, "report.html"), renderReportHtml(report));
  const cache = redis === undefined ? getRedis() : redis;
  if (!cache) throw new Error("Redis is required to publish and deduplicate the Pitch Lab weekly report.");
  const published = await publishPitchLabReport(report, { redis: cache, now });
  await sendTelegramOnce(
    `pitchlab:telegram:weekly:${etDateString(now())}`,
    formatPitchLabWeeklyTelegram(report),
    { redis: cache, send },
  );
  // Deliberately NOT refreshing the dashboard snapshot here: the daily cycle owns it (it knows the run
  // summary); a weekly overwrite would drop the latest run's status and dropped/shortfall counts.
  console.log(`[PitchLab] report written (${report.totals.pitches} pitches); published=${published}`);
  return { status: "ok", pitches: report.totals.pitches, published };
}

/**
 * The agent's mandate weights read fresh from config/scoring/mandate-v2.js (a new module
 * instance, so an edit made since this process started is seen), and whether they differ
 * from the copy this process loaded at start-up. Read-only.
 */
export async function currentAgentScoring({ agentId = AGENT_ID, loaded = AGENT_SCORING[agentId], importFresh } = {}) {
  const load = importFresh ?? (() => import(`../config/scoring/mandate-v2.js?fresh=${Date.now()}`));
  const fresh = await load();
  const scoring = fresh.AGENT_SCORING?.[agentId];
  if (!scoring?.categories) throw new Error(`no mandate scoring config for ${agentId} on disk — refusing to review against unknown weights`);
  const weights = (config) => JSON.stringify(Object.entries(config?.categories ?? {}).map(([id, category]) => [id, category.maxPoints, Object.entries(category.metrics ?? {}).map(([metricId, spec]) => [metricId, spec.points, spec.higherIsBetter !== false])]));
  // The review also weighs the tracked 0-weight category (TRACKED_METRICS) from the same file;
  // staleness is judged on the live weights only.
  const withTracked = typeof fresh.reviewScoring === "function" ? fresh.reviewScoring(agentId, scoring) : scoring;
  return { scoring: withTracked, stale: weights(scoring) !== weights(loaded) };
}

/**
 * Weekly Mandate Review: load pitches + outcomes from Postgres, derive the
 * statistical report, run generateMandateReview, persist to Postgres (append-
 * only), publish to Redis for the website, and send one Telegram digest.
 *
 * Runs weekly at 19:40 ET on the week's last trading day, one hour after that day's
 * daily pitch + grade run (lib/pitch-lab/schedule.js is the one rule). Idempotent: the
 * Postgres content-hash key deduplicates any re-run with identical data.
 *
 * This function never modifies the mandate config, creates a proposal, writes
 * to a ledger, or contacts a broker.
 */
export async function runPitchLabMandateReview({ env = process.env, now = () => new Date(), store, pool, redis, send, sendFile, sendImage, loadScoring = currentAgentScoring } = {}) {
  if (!pitchLabEnabled(env)) return { status: "disabled" };
  const canonical = store ?? openPostgresPitchStore({ pool });
  const [pitchRows, outcomeRows] = await Promise.all([canonical.listPitches(), canonical.listOutcomes()]);
  const report = analyzePitchLab({ pitches: pitchRows, outcomes: outcomeRows, now: now() });
  // Always size suggestions against the mandate as it is on disk NOW, not as it was when
  // this long-running process started.
  const { scoring, stale } = await loadScoring();
  if (stale) {
    const warning = "Pitch Lab is running with older mandate weights than config/scoring/mandate-v2.js on disk. This review used the file's current weights, but new pitches are still being scored with the old ones: run `pm2 restart pitch-lab`.";
    console.error(`[PitchLab] ${warning}`);
    try { await (send ?? sendMessage)(`🚨 ${warning}`); } catch (_) {}
  }
  let review;
  try {
    review = generateMandateReview(report, scoring, { now: now(), agentId: AGENT_ID });
  } catch (error) {
    console.error(`[PitchLab] Mandate Review generation failed: ${error.message}`);
    try { await sendMessage(`🚨 Pitch Lab Mandate Review generation failed: ${String(error?.message ?? error).slice(0, 300)}`); } catch (_) {}
    throw error;
  }

  // Persist to Postgres (append-only; a rerun on identical data maps to the same id).
  // On a duplicate, publish and announce the stored review, not the new copy.
  let stored = false;
  try {
    review = await canonical.appendMandateReview(review);
    stored = true;
  } catch (error) {
    if (error?.code === "mandate_review_already_recorded") {
      stored = true;
      const existing = (await canonical.listMandateReviews({ agentId: review.agentId })).find((row) => row.id === error.reviewId);
      if (existing) review = existing;
      console.log(`[PitchLab] Mandate Review already stored for this content; skipping duplicate write.`);
    } else {
      console.error(`[PitchLab] Mandate Review Postgres write failed: ${error.message}`);
      try { await sendMessage(`🚨 Pitch Lab Mandate Review Postgres write failed: ${String(error?.message ?? error).slice(0, 300)}`); } catch (_) {}
      throw error;
    }
  }

  const cache = redis === undefined ? getRedis() : redis;
  if (!cache) throw new Error("Redis is required to publish the Mandate Review for the website.");
  const published = await publishMandateReview(review, { redis: cache, now });
  if (!published) {
    console.error("[PitchLab] Mandate Review published=false — Redis not configured. Website will not update.");
    try { await sendMessage("🚨 Pitch Lab Mandate Review could not be published to Redis (not configured)."); } catch (_) {}
  }

  const historyPublished = await refreshReviewHistory({ store: canonical, agentId: review.agentId, redis: cache, now });

  // The review can run long (matrix + table): send it in whole parts.
  await sendTelegramOnce(
    `pitchlab:telegram:mandate-review:${review.id ?? review.period}`,
    formatMandateReviewTelegram(review),
    { redis: cache, send: async (text) => { for (const part of splitTelegramMessage(text)) await (send ?? sendMessage)(part); } },
  );

  // The chart, the spreadsheet and the paste-ready conclusion ride with the message every week.
  // Each is sent once (deduplicated) and a failure is loud but does not undo the stored review.
  const extras = { chart: false, spreadsheet: false, conclusion: false };
  const attach = async (what, key, build, deliver) => {
    try {
      const payload = build();
      if (payload == null) return;
      extras[what] = await sendTelegramOnce(`pitchlab:telegram:mandate-review-${key}:${review.id ?? review.period}`, payload, { redis: cache, send: deliver });
    } catch (error) {
      console.error(`[PitchLab] Mandate Review ${what} was NOT sent: ${error?.message ?? error}`);
      try { await (send ?? sendMessage)(`🚨 Pitch Lab Mandate Review ${what} could not be sent: ${String(error?.message ?? error).slice(0, 300)}`); } catch (_) {}
    }
  };
  await attach("chart", "chart", () => renderWeightChartPng(review.adjustments), (data) => (sendImage ?? sendPhoto)({
    filename: `mandate-weights-${review.period}.png`, data, caption: review.summary?.headline ?? `Mandate weights ${review.period}`,
  }));
  await attach("spreadsheet", "xlsx", () => buildXlsx(buildReviewExport({ review, report, pitches: pitchRows, outcomes: outcomeRows })), (data) => (sendFile ?? sendDocument)({
    filename: `mandate-review-${review.period}.xlsx`, data,
    caption: `Mandate Review ${review.period}: weekly matrix, suggested changes, change request, every pitch.`,
    mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  }));
  await attach("conclusion", "conclusion", () => review.conclusion ?? null, async (text) => { for (const part of splitTelegramMessage(text)) await (send ?? sendMessage)(part); });
  const spreadsheetSent = extras.spreadsheet;

  // Move the website's "next Mandate Review" date on to next week's review now, not at
  // Monday's grading run. Non-fatal, like every snapshot refresh.
  const snapshotPublished = await refreshSnapshotFromStore({ store: canonical, pitches: pitchRows, outcomes: outcomeRows, redis: cache, now });

  console.log(`[PitchLab] Mandate Review complete: status=${review.status} stored=${stored} published=${published} history=${historyPublished} snapshot=${snapshotPublished} chart=${extras.chart} spreadsheet=${spreadsheetSent} conclusion=${extras.conclusion}`);
  return { status: review.status, stored, published, historyPublished, snapshotPublished, spreadsheetSent, chartSent: extras.chart, conclusionSent: extras.conclusion };
}

/**
 * Rebuild the website snapshot from Postgres outside the daily cycle (after a deploy,
 * after the weekly review). Attaches the latest pitch day's run summary when Redis
 * still holds it, so the page's "latest run" status is not downgraded to unknown.
 */
async function refreshSnapshotFromStore({ store, pitches, outcomes, redis, now }) {
  try {
    const [pitchRows, outcomeRows] = pitches && outcomes ? [pitches, outcomes] : await Promise.all([store.listPitches(), store.listOutcomes()]);
    const lastDate = pitchRows.map((p) => etDateString(new Date(p.pitchedAt))).filter(Boolean).sort().at(-1) ?? null;
    let run = null;
    if (lastDate) {
      try {
        const value = await redis.get(dailyRunKey(lastDate));
        run = typeof value === "string" ? JSON.parse(value) : value ?? null;
      } catch (error) {
        console.warn(`[PitchLab] run summary for ${lastDate} unavailable; snapshot shows its status as unknown: ${error.message}`);
      }
    }
    return await refreshDashboardSnapshot({ pitches: pitchRows, outcomes: outcomeRows, run, redis, now });
  } catch (error) {
    console.error(`[PitchLab] snapshot refresh failed (non-fatal): ${error?.message ?? error}`);
    return false;
  }
}

/** Manual: republish the website snapshot now (read-only on Postgres; writes the one snapshot key). */
export async function runPitchLabSnapshot({ env = process.env, now = () => new Date(), store, pool, redis } = {}) {
  if (!pitchLabEnabled(env)) return { status: "disabled" };
  const cache = redis === undefined ? getRedis() : redis;
  if (!cache) throw new Error("Redis is required to publish the Pitch Lab snapshot.");
  const published = await refreshSnapshotFromStore({ store: store ?? openPostgresPitchStore({ pool }), redis: cache, now });
  return { status: published ? "ok" : "failed", published };
}

/**
 * Republish every stored review period (Postgres → the website's history index).
 * Presentation only: a failure is loud (log + Telegram) but never undoes or fails
 * the review that was already stored and published.
 */
export async function refreshReviewHistory({ store, agentId = AGENT_ID, redis, now = () => new Date(), publish = publishMandateReviewHistory, notify = sendMessage, log = console } = {}) {
  try {
    const reviews = await store.listMandateReviews({ agentId });
    const published = await publish(reviews, { redis, now });
    if (!published) throw new Error("Redis not configured");
    return true;
  } catch (error) {
    log.error(`[PitchLab] Mandate Review history was NOT published: ${error?.message ?? error}`);
    try { await notify(`🚨 Pitch Lab Mandate Review history could not be published: ${String(error?.message ?? error).slice(0, 300)}`); } catch (_) {}
    return false;
  }
}

/** Manual repair: republish the review history from Postgres without generating a review. */
export async function runPitchLabReviewHistory({ env = process.env, now = () => new Date(), store, pool, redis } = {}) {
  if (!pitchLabEnabled(env)) return { status: "disabled" };
  const cache = redis === undefined ? getRedis() : redis;
  if (!cache) throw new Error("Redis is required to publish the Mandate Review history.");
  const published = await refreshReviewHistory({ store: store ?? openPostgresPitchStore({ pool }), redis: cache, now });
  return { status: published ? "ok" : "failed", published };
}

/**
 * Manual only: write the Mandate Review as a spreadsheet (.xlsx + one .csv per tab) under
 * the Pitch Lab data directory, from the canonical Postgres records. Reads only; it stores
 * no review, publishes nothing and sends no Telegram message.
 */
export async function runPitchLabReviewExport({ env = process.env, now = () => new Date(), store, pool, outDir, loadScoring = currentAgentScoring } = {}) {
  if (!pitchLabEnabled(env)) return { status: "disabled" };
  const canonical = store ?? openPostgresPitchStore({ pool });
  const [pitchRows, outcomeRows] = await Promise.all([canonical.listPitches(), canonical.listOutcomes()]);
  const report = analyzePitchLab({ pitches: pitchRows, outcomes: outcomeRows, now: now() });
  const review = generateMandateReview(report, (await loadScoring()).scoring, { now: now(), agentId: AGENT_ID });
  const written = writeReviewExport({ review, report, pitches: pitchRows, outcomes: outcomeRows, outDir: outDir ?? path.join(defaultPitchLabDir(env), "review-export") });
  console.log(`[PitchLab] Mandate Review export written: ${written.xlsxPath}`);
  return { status: "ok", reviewStatus: review.status, pitches: pitchRows.length, ...written };
}

export const consensusCollectEnabled = (env = process.env) => env.PITCH_LAB_CONSENSUS_COLLECT?.trim() === "1";

/**
 * Daily consensus collection for the pool Agent One pitches from (lib/pitch-lab/consensus-plan.js
 * explains why). Appends observations to the same durable, append-only consensus history the
 * universe and peer jobs already write (consensus_snapshots), through the same row builder, so
 * estimate revisions and revenue beat have history behind them by the time a name is pitched.
 *
 * Research data only: no model call, no proposal, no order path. Off unless
 * PITCH_LAB_CONSENSUS_COLLECT=1. One unavailable ticker never stops the pass; a failed write
 * is loud. Rows are checkpointed so an interrupted pass keeps what it collected.
 */
export async function runPitchLabConsensusCollect({
  env = process.env,
  now = () => new Date(),
  pool,
  getCatalog = getUniverseCatalog,
  getConsensusTrend,
  readLatest,
  saveSnapshots,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  limit = Math.floor(positive(env.PITCH_LAB_CONSENSUS_LIMIT, DEFAULT_CONSENSUS_PLAN.limit)),
  paceMs = 300,
  checkpoint = 25,
} = {}) {
  if (!pitchLabEnabled(env)) return { status: "disabled" };
  if (!consensusCollectEnabled(env)) return { status: "disabled", reason: "PITCH_LAB_CONSENSUS_COLLECT is not 1" };
  const store = await import("../lib/pg/consensus-snapshots.js");
  if (!saveSnapshots && !store.consensusStoreConfigured({ pool })) throw new Error("DATABASE_URL is required to collect consensus history.");
  const fetchTrend = getConsensusTrend ?? (await import("../lib/yahoo.js")).fetchConsensusTrend;
  const latest = readLatest ?? ((args) => store.readLatestConsensusTimes(args, { pool }));
  const save = saveSnapshots ?? ((rows) => store.writeConsensusSnapshots(rows, { pool }));

  const catalog = await getCatalog();
  if (!catalog || !Object.keys(catalog).length) throw new Error("universe catalog unavailable — no consensus collected");
  const ranked = rankedAgentOnePool({ catalog, riskLimits: loadRiskLimits() }).map((candidate) => candidate.ticker);
  const plan = planConsensusCollection({ rankedTickers: ranked, lastSeen: await latest({ tickers: ranked }), now: now(), limit });

  const summary = { status: "ok", poolSize: plan.poolSize, planned: plan.tickers.length, alreadyFresh: plan.fresh, neverSeen: plan.neverSeen, observed: 0, stored: 0, unavailable: 0, writeFailures: 0, daysToCoverPool: plan.daysToCoverPool };
  let batch = [];
  const flush = async () => {
    if (!batch.length) return;
    const rows = batch;
    batch = [];
    try {
      summary.stored += (await save(rows)).inserted ?? 0;
    } catch (error) {
      summary.writeFailures += rows.length;
      summary.status = "partial";
      console.error(`[PitchLab] consensus snapshot write FAILED (${rows.length} observations lost): ${error?.message ?? error}`);
    }
  };
  for (const [index, ticker] of plan.tickers.entries()) {
    if (index > 0) await sleep(paceMs);
    try {
      const trend = await fetchTrend(ticker);
      // This quarter, next quarter, this year and next year from the one fetch: the extra
      // periods build the next-12-month history the mandate's estimate-revision rule needs.
      const rows = trend ? consensusSnapshotRows({ ...trend, ticker }, { now }) : [];
      if (rows.length) {
        batch.push(...rows);
        summary.observed += 1;
      } else summary.unavailable += 1;
    } catch (error) {
      summary.unavailable += 1;
      console.warn(`[PitchLab] ${ticker} consensus unavailable: ${error?.message ?? error}`);
    }
    if (batch.length >= checkpoint) await flush();
  }
  await flush();
  // A source that answers for nothing is an outage, not a quiet day (fetchConsensusTrend
  // swallows its own errors and returns null): fail the job so the scheduler pages.
  if (summary.planned > 0 && summary.observed === 0) {
    throw new Error(`consensus collection observed nothing: the source returned no consensus for any of ${summary.planned} tickers`);
  }
  if (summary.observed < summary.planned / 2) {
    summary.status = "partial";
    console.error(`[PitchLab] consensus collect: only ${summary.observed} of ${summary.planned} tickers returned consensus — the source may be refusing requests.`);
  }
  // Every write failing is a broken collector, not a quiet day: fail the job so the scheduler pages.
  if (summary.observed > 0 && summary.stored === 0 && summary.writeFailures === summary.observed) {
    throw new Error(`consensus collection stored nothing: all ${summary.observed} observations failed to write`);
  }
  console.log(`[PitchLab] consensus collect: ${summary.observed}/${summary.planned} observed, ${summary.stored} stored, ${summary.unavailable} unavailable, pool ${summary.poolSize} (${summary.neverSeen} never observed before this run, ~${summary.daysToCoverPool} days per full pass)`);
  return summary;
}

/** The scheduler's atomic daily unit: finish all pitches, then grade and notify. */
export async function runPitchLabDailyCycle({ runDaily = runPitchLabDaily, runGrade = runPitchLabGrade } = {}) {
  const daily = await runDaily();
  if (["disabled", "holiday"].includes(daily?.status) || daily?.dryRun) return daily;
  // The daily write already succeeded. Carry that completion evidence in
  // memory so a transient Redis read cannot silently suppress grading/digest.
  const gradeResult = await runGrade({ dailyRun: phoneSafeRunSummary(daily) });
  if (gradeResult?.status === "deferred") {
    const error = new Error(`Pitch Lab grading deferred after a completed daily run: ${gradeResult.reason ?? "unknown reason"}`);
    error.code = "pitch_lab_grade_deferred";
    throw error;
  }
  return { ...daily, grade: gradeResult, status: gradeResult.status === "ok" ? daily.status : gradeResult.status };
}

// Manual run: `node jobs/pitch-lab-daily.js [daily|grade|report|mandate-review|review-history|snapshot|review-export|consensus-collect] [--dry-run]`
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const [task = "daily"] = process.argv.slice(2).filter((a) => !a.startsWith("--"));
  const jobs = { daily: runPitchLabDaily, grade: runPitchLabGrade, report: runPitchLabReport, "mandate-review": runPitchLabMandateReview, "review-history": runPitchLabReviewHistory, snapshot: runPitchLabSnapshot, "review-export": runPitchLabReviewExport, "consensus-collect": runPitchLabConsensusCollect };
  if (!jobs[task]) {
    console.error("usage: node jobs/pitch-lab-daily.js [daily|grade|report|mandate-review|review-history|snapshot|review-export|consensus-collect] [--dry-run]   (requires PITCH_LAB_ENABLED=1)");
    process.exit(1);
  }
  const result = await jobs[task]({ dryRun: process.argv.includes("--dry-run") });
  console.log(JSON.stringify(result, null, 2));
  if (result.status === "disabled") console.error("[PitchLab] disabled — set PITCH_LAB_ENABLED=1 to run.");
}
