/**
 * Pitch Lab ↔ peer-data bridge.
 *
 * Pitch Lab (lib/pitch-lab/) is deliberately database-free: a test fails if it
 * imports Redis, Sheets, Postgres or a broker. This module is the single, narrow
 * seam between it and the peer table the main pipeline already maintains:
 *
 *   READ   — `getPeerMetrics()`  (pm:peer-metrics, written by the nightly peer jobs)
 *   WRITE  — `requestPeerCoverage()` (the existing bounded, ticker-keyed request
 *            queue the 5:30 PM peer-coverage-refresh job consumes), and only when
 *            PITCH_LAB_PEER_REQUESTS=1; and `publishPitchLabReport()`, one constant
 *            namespaced key (`pitchlab:report`) for the website. It never writes
 *            peer metrics, proposals, ledgers or anything else, and never calls a
 *            model or an order path.
 *
 * Nothing imports this module from lib/pitch-lab/ (tested), and nothing schedules it.
 * Every dependency is injectable so the logic is unit-tested without Redis or network.
 */
import { buildFeatures } from "./pitch-lab/features.js";
import { computePeerRanksDetailed, hasCoverageGap } from "./pitch-lab/peer-rank.js";
import { peerMetricsRow } from "./mandate-metrics.js";
import { selectRevenueBeatPair } from "./consensus-snapshot.js";
import { percentileRank } from "./peer-scoring.js";

export const PEER_REQUEST_SOURCE = "pitch-lab";
const PRICE_HISTORY_DAYS = 330; // ~220 sessions, enough for the 200-day average
const DAY_MS = 86_400_000;

export const peerRequestsEnabled = (env = process.env) => env.PITCH_LAB_PEER_REQUESTS?.trim() === "1";

/**
 * Peer ranks for one candidate pitch, plus (optionally) a coverage request for
 * any metric that could not be ranked.
 *
 * @returns {Promise<{peers: object, distributions: object, request: {filed: boolean, reason: string|null}}>}
 *   `distributions` are the raw peer values behind the ranks (for the full mandate scorer).
 *   `peers` is the block to pass to buildPitch. `request` is for the caller's log
 *   only: it is not stored on the (immutable, content-hashed) pitch.
 */
export async function peersForPitch({
  ticker,
  features,
  asOf,
  industry = null,
  sector = null,
  requestsEnabled = peerRequestsEnabled(),
  getMetrics,
  requestCoverage,
} = {}) {
  const read = getMetrics ?? (await import("./redis.js")).getPeerMetrics;
  let peerMetrics = null;
  try {
    peerMetrics = await read();
  } catch (error) {
    console.error(`[PitchLabPeers] could not read the peer table for ${ticker}: ${error?.message ?? error}`);
  }

  const { peers, distributions, peerTickers = [] } = computePeerRanksDetailed({ ticker, features, peerMetrics, asOf, industry, sector });
  const tracked = trackedPeerPercentiles({ features, peerMetrics, peerTickers });
  const request = { filed: false, reason: null };
  // An outage is reported as one even though no individual metric shows a "gap".
  if (peers.reason === "peer_data_unavailable") return { peers, distributions, tracked, request: { filed: false, reason: "peer_data_unavailable" } };
  if (!hasCoverageGap(peers)) return { peers, distributions, tracked, request };

  if (!requestsEnabled) request.reason = "requests_disabled";
  else if (!peers.industry && !peers.sector) request.reason = "no_classification";
  else {
    try {
      const file = requestCoverage ?? (await import("./redis.js")).requestPeerCoverage;
      const stored = await file({ ticker, industry: peers.industry, sector: peers.sector, source: PEER_REQUEST_SOURCE });
      if (stored) request.filed = true;
      else request.reason = "request_not_stored";
    } catch (error) {
      request.reason = "request_failed";
      console.error(`[PitchLabPeers] peer coverage request for ${ticker} FAILED (its cohort will not be collected): ${error?.message ?? error}`);
    }
  }
  return { peers, distributions, tracked, request };
}

/** Peers needed before a tracked value is ranked (same bar as the mandate metrics). */
export const TRACKED_PEER_MIN = 8;

/**
 * Industry-peer percentiles for the tracked operating margin and FCF yield, from the peer
 * rows' `quant` values (written by the nightly peer jobs) over the SAME resolved peer set as
 * the mandate metrics. Returned as feature entries; a value with too few peers stays missing.
 */
export function trackedPeerPercentiles({ features = {}, peerMetrics = null, peerTickers = [] } = {}) {
  const out = {};
  for (const [field, feature] of [["operatingMargin", "operatingMarginPeerPct"], ["fcfYield", "fcfYieldPeerPct"]]) {
    const own = features?.[field]?.value ?? null;
    const values = peerTickers.map((t) => peerMetrics?.[t]?.quant?.[field]).filter((v) => typeof v === "number" && Number.isFinite(v));
    if (own == null || values.length < TRACKED_PEER_MIN) {
      out[feature] = { value: null, asOf: null, missingReason: "peer_rank_unavailable" };
      continue;
    }
    const percentile = percentileRank(own, [...values, own], true);
    out[feature] = percentile == null ? { value: null, asOf: null, missingReason: "peer_rank_unavailable" } : { value: Math.round(percentile * 1e4) / 1e4, asOf: features?.[field]?.asOf ?? null };
  }
  return out;
}

/**
 * Everything a pitch needs about one company, fetched the way the research scan
 * fetches it (Yahoo fundamentals, EDGAR facts, daily bars) and stamped at one
 * instant. Bars dated after `asOf` are dropped so no price feature looks ahead.
 * Throws when fundamentals or price bars are unavailable: a pitch with no entry
 * reference cannot be graded, so the caller must drop it loudly, not pitch blind.
 */
export async function gatherCandidateData({
  ticker,
  now = () => new Date(),
  getFundamentals,
  getCompanyFacts,
  getBars,
} = {}) {
  const symbol = String(ticker ?? "").trim().toUpperCase();
  if (!symbol) throw new TypeError("gatherCandidateData requires a ticker");
  const fetchFundamentals = getFundamentals ?? (await import("./yahoo.js")).fetchFundamentals;
  const fetchBars = getBars ?? (await import("./yahoo.js")).fetchDailyBars;
  const fetchFacts = getCompanyFacts ?? (await import("./edgar.js")).fetchCompanyFacts;

  const asOf = now().toISOString();
  const asOfMs = Date.parse(asOf);
  const fundamentals = await fetchFundamentals(symbol);
  if (!fundamentals || fundamentals.error) throw new Error(`fundamentals unavailable for ${symbol}: ${fundamentals?.error ?? "no response"}`);
  let companyfacts = null;
  try {
    companyfacts = await fetchFacts(symbol);
  } catch (error) {
    console.warn(`[PitchLabPeers] EDGAR facts unavailable for ${symbol}: ${error?.message ?? error}`);
  }
  const fetched = await fetchBars(symbol, { period1: new Date(asOfMs - PRICE_HISTORY_DAYS * DAY_MS) });
  const bars = (Array.isArray(fetched) ? fetched : []).filter((bar) => {
    const at = bar?.date instanceof Date ? bar.date.getTime() : Date.parse(bar?.date);
    return Number.isFinite(at) && at <= asOfMs;
  });
  const last = bars.at(-1);
  const price = last?.close;
  if (!(typeof price === "number" && Number.isFinite(price) && price > 0)) throw new Error(`no price bars for ${symbol}: no entry reference`);
  const lastAt = last.date instanceof Date ? last.date : new Date(last.date);

  const features = buildFeatures({ fundamentals, companyfacts, bars, marketCap: fundamentals.marketCap ?? null, asOf });
  // The same metric vector + EDGAR `derived` bundle the nightly peer job stores, so the
  // full mandate scorer sees what it sees in production.
  const scoringRow = peerMetricsRow(fundamentals, companyfacts, { now: () => new Date(asOf) });
  return {
    mandateMetrics: scoringRow.metrics,
    derived: scoringRow.derived,
    ticker: symbol,
    asOf,
    fundamentals,
    companyfacts,
    bars,
    features,
    entryReference: { price, asOf: lastAt.toISOString() },
    industry: fundamentals.industry ?? null,
    sector: fundamentals.sector ?? null,
  };
}

/**
 * Dry run for one ticker: gather the data the scan gathers, rank it against
 * the peer table, and report. Records nothing and files no request unless
 * `requestsEnabled` is true. This is the Jetson check for real peer coverage.
 */
export async function peerCheck({ ticker, requestsEnabled = false, getMetrics, requestCoverage, ...fetchers } = {}) {
  const data = await gatherCandidateData({ ticker, ...fetchers });
  const { peers, request } = await peersForPitch({
    ticker: data.ticker,
    features: data.features,
    asOf: data.asOf,
    industry: data.industry,
    sector: data.sector,
    requestsEnabled,
    getMetrics,
    requestCoverage,
  });
  return { ticker: data.ticker, asOf: data.asOf, features: data.features, peers, request };
}

export const PITCH_LAB_REPORT_KEY = "pitchlab:report";

/**
 * Publish the weekly report for the website to read. The ONLY write besides
 * the coverage-request queue, and confined to one namespaced key: the key is a
 * constant, never caller-supplied, so this cannot touch a pm:* production key.
 * Returns true when stored; false (and loud) when Redis is not configured.
 */
export async function publishPitchLabReport(report, { redis, now = () => new Date() } = {}) {
  if (!report || typeof report !== "object" || !report.schemaVersion) throw new TypeError("publishPitchLabReport requires a report with a schemaVersion");
  const client = redis ?? (await import("./redis.js")).getRedis();
  if (!client) {
    console.error("[PitchLabPeers] Redis not configured — Pitch Lab report NOT published.");
    return false;
  }
  await client.set(PITCH_LAB_REPORT_KEY, JSON.stringify({ publishedAt: now().toISOString(), report }));
  return true;
}

export const PITCH_LAB_MANDATE_REVIEW_KEY = "pitchlab:mandate-review";

/**
 * Publish the latest Mandate Review for the website. One namespaced key —
 * never caller-supplied, so this cannot touch a pm:* production key.
 * Returns true when stored; false (and loud) when Redis is not configured.
 */
export async function publishMandateReview(review, { redis, now = () => new Date() } = {}) {
  if (!review || typeof review !== "object" || !review.schemaVersion) throw new TypeError("publishMandateReview requires a review with a schemaVersion");
  const client = redis ?? (await import("./redis.js")).getRedis();
  if (!client) {
    console.error("[PitchLabPeers] Redis not configured — Mandate Review NOT published.");
    return false;
  }
  await client.set(PITCH_LAB_MANDATE_REVIEW_KEY, JSON.stringify({ publishedAt: now().toISOString(), review }));
  return true;
}

/**
 * Point-in-time consensus bundle for one candidate, in the shape assembleMandateInputs
 * expects ({ snapshot, history, actualRevenue }), or null when there is no history or the
 * store cannot be read. A failure degrades revBeat/estimateRevisions to missing (never
 * zero) and is logged. Rows retrieved after `asOf` are excluded by the read itself.
 */
export async function consensusForPitch({ ticker, derived = null, asOf, readHistories } = {}) {
  const symbol = String(ticker ?? "").trim().toUpperCase();
  try {
    const read = readHistories ?? (await import("./pg/consensus-snapshots.js")).readConsensusHistories;
    const histories = await read({ tickers: [symbol], asOf });
    const history = histories?.get?.(symbol) ?? [];
    if (!history.length) return null;
    const { snapshot, actualRevenue } = selectRevenueBeatPair({ history, revenueQuarters: derived?._revenueQuarterSeries ?? [], asOf });
    return { snapshot, history, actualRevenue };
  } catch (error) {
    console.error(`[PitchLabPeers] consensus history unavailable for ${symbol} (revBeat/estimateRevisions score as missing): ${error?.message ?? error}`);
    return null;
  }
}
