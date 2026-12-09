/**
 * 13F ingest — the pure decisions between "SEC files streamed" and "rows stored", plus the
 * dry run's go / no-go verdict. No I/O. docs/roadmaps/13f-ingestion-plan.md phases 2-4.
 *
 *   dryRunVerdict      READY / NOT_READY from a dry-run report, with one line per check
 *   periodsToStore     which report periods in the downloaded files are complete enough
 *   mergeAggregates    totals across several data-set files (an accession lives in one file)
 *   holdingRows        rows for thirteen_f_holdings
 *   cusipMapRows       rows for thirteen_f_cusip_map from a reconciled lookup
 *   cusipsToLookUp     which CUSIPs still need an OpenFIGI lookup (cache; nulls retried later)
 *   quartersByTicker   stored rows -> deriveThirteenFEvidence `quarters`, per ticker
 */

const DAY = 86_400_000;
const isQuarterEnd = (iso) => /^\d{4}-(03-31|06-30|09-30|12-31)$/.test(String(iso));
const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  if (!s.length) return null;
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

export const VERDICT_RULES = Object.freeze({
  minCusipsInMainPeriod: 3000, // a real quarter holds tens of thousands; a few hundred means a parse problem
  minSamplesMapped: 8,         // of the 11 default sample tickers
  maxConflictShare: 0.05,      // OpenFIGI vs SEC fails-to-deliver disagreements, of CUSIPs looked up
  minOwnershipSamples: 5,
  ownershipMedianRange: [40, 100], // large caps are mostly 55-80% institutionally owned
  maxOwnershipPct: 130,            // above this, holdings are being double counted
  maxUnknownAmendmentShare: 0.02,
  maxPeakMemoryMb: 1500,
  slowSeconds: 900,
});

/**
 * Go / no-go for storing 13F data, from a dry-run report. `blocking` checks decide READY;
 * the others are warnings worth reading but do not stop the backfill.
 */
export function dryRunVerdict(report, rules = VERDICT_RULES) {
  const checks = [];
  const add = (name, pass, detail, blocking = true) => checks.push({ name, pass: Boolean(pass), blocking, detail });
  if (!report || report.status === "failed") {
    add("dry_run_completed", false, report?.error ?? "no report");
    return { verdict: "NOT_READY", reason: report?.error ?? "dry run did not complete", checks };
  }
  add("data_set_files_listed", report.dataSetFiles?.count > 0, `${report.dataSetFiles?.count ?? 0} files, naming: ${report.dataSetFiles?.namingStyle ?? "unknown"}`);
  add("headers_match_parser", report.headers?.requiredPresent === true, "SUBMISSION, COVERPAGE and INFOTABLE carry every column the parser needs");
  const main = report.holdings?.periods?.[0] ?? null;
  add("holdings_parsed", (main?.cusips ?? 0) >= rules.minCusipsInMainPeriod, main ? `${main.period}: ${main.cusips} CUSIPs, ${main.positions} positions` : "no report period found");
  const filings = report.filings ?? {};
  const unknownShare = filings.filings ? (filings.unknownAmendments ?? 0) / filings.filings : 0;
  add("amendments_understood", unknownShare <= rules.maxUnknownAmendmentShare, `${filings.unknownAmendments ?? 0} of ${filings.filings ?? 0} filings have an amendment type the parser does not know`, false);
  const samples = report.samples ?? [];
  const mapped = samples.filter((s) => s.cusip).length;
  add("sample_tickers_mapped", mapped >= Math.min(rules.minSamplesMapped, samples.length), `${mapped} of ${samples.length} mapped (${samples.filter((s) => !s.cusip).map((s) => s.ticker).join(", ") || "all"}${mapped === samples.length ? "" : " missing"})`);
  const lookedUp = report.mapping?.cusipsLookedUp ?? 0;
  const disagree = report.mapping?.agreement?.disagree ?? 0;
  add("map_sources_agree", lookedUp > 0 && disagree / lookedUp <= rules.maxConflictShare, `${disagree} OpenFIGI vs SEC disagreements of ${lookedUp} looked up`);
  add("openfigi_reachable", (report.mapping?.openFigiResolved ?? 0) > 0, `${report.mapping?.openFigiResolved ?? 0} CUSIPs resolved, ${report.mapping?.openFigiErrors?.length ?? 0} error batches`);
  const pcts = samples.map((s) => s.ownershipPct).filter(Number.isFinite);
  const mid = median(pcts);
  const [lo, hi] = rules.ownershipMedianRange;
  add(
    "ownership_plausible",
    pcts.length >= rules.minOwnershipSamples && mid >= lo && mid <= hi && Math.max(...pcts) <= rules.maxOwnershipPct,
    `${pcts.length} samples, median ${mid ?? "n/a"}%, max ${pcts.length ? Math.max(...pcts) : "n/a"}% (expect median ${lo}-${hi}%, none above ${rules.maxOwnershipPct}%)`,
  );
  add("openfigi_key", report.mapping?.openFigiKey === "present", report.mapping?.openFigiKey === "present" ? "present" : "absent: the backfill works but maps far fewer CUSIPs per minute", false);
  const cost = report.cost ?? {};
  add("memory_ok", (cost.peakMemoryMb ?? Infinity) <= rules.maxPeakMemoryMb, `peak ${cost.peakMemoryMb ?? "?"} MB`);
  add("run_time", (cost.seconds ?? 0) <= rules.slowSeconds, `${cost.seconds ?? "?"} s`, false);
  const failed = checks.filter((c) => c.blocking && !c.pass);
  return {
    verdict: failed.length ? "NOT_READY" : "READY",
    reason: failed.length ? failed.map((c) => `${c.name}: ${c.detail}`).join("; ") : null,
    checks,
  };
}

/**
 * Complete report periods, newest first, at most `count`. A period is complete when it is a
 * calendar quarter end and holds at least `minShare` of the busiest period's positions (the
 * stragglers of old quarters, filed late, are tiny and must not be stored as a "quarter").
 */
export function periodsToStore(periodStats = [], { count = 3, minShare = 0.5 } = {}) {
  const quarters = periodStats.filter((p) => isQuarterEnd(p.period) && p.positions > 0);
  const busiest = Math.max(0, ...quarters.map((p) => p.positions));
  return quarters
    .filter((p) => p.positions >= busiest * minShare)
    .map((p) => p.period)
    .sort((a, b) => b.localeCompare(a))
    .slice(0, count);
}

/** Sum several aggregateInfotable `byPeriod` maps (each accession appears in one file only). */
export function mergeAggregates(byPeriodMaps = []) {
  const out = new Map();
  for (const byPeriod of byPeriodMaps) {
    for (const [period, byCusip] of byPeriod) {
      if (!out.has(period)) out.set(period, new Map());
      const target = out.get(period);
      for (const [cusip, entry] of byCusip) {
        const prev = target.get(cusip) ?? { shares: 0, positions: 0 };
        target.set(cusip, { shares: prev.shares + entry.shares, positions: prev.positions + entry.positions });
      }
    }
  }
  return out;
}

/** Period summary for logging and the files table: [{ period, cusips, positions }], busiest first. */
export function periodStats(byPeriod) {
  return [...byPeriod.entries()]
    .map(([period, byCusip]) => ({ period, cusips: byCusip.size, positions: [...byCusip.values()].reduce((s, e) => s + e.positions, 0) }))
    .sort((a, b) => b.positions - a.positions);
}

/** Rows for thirteen_f_holdings: chosen periods, CUSIPs held in at least `minPositions` positions. */
export function holdingRows({ byPeriod, periods, sourceFiles, publishedAt, computedAt, minPositions = 5 }) {
  const rows = [];
  for (const period of periods) {
    for (const [cusip, entry] of byPeriod.get(period) ?? []) {
      if (entry.positions < minPositions) continue;
      rows.push({ cusip, periodOfReport: period, institutionalShares: Math.round(entry.shares), positions: entry.positions, sourceFiles, publishedAt, computedAt });
    }
  }
  return rows;
}

/**
 * Rows for thirteen_f_cusip_map from one lookup pass. Every CUSIP looked up gets a row:
 * mapped (ticker + sources), conflict (ticker null, conflict true: never used), or no answer
 * (ticker null). `reconciled` is reconcileCusipMap's output for exactly these CUSIPs.
 */
export function cusipMapRows({ cusips, reconciled, lookedUpAt }) {
  const byCusip = new Map();
  for (const [ticker, { cusip, sources }] of Object.entries(reconciled.cusipByTicker ?? {})) byCusip.set(cusip, { cusip, ticker, sources, conflict: false, lookedUpAt });
  for (const conflict of reconciled.conflicts ?? []) {
    const ids = conflict.cusip ? [conflict.cusip] : conflict.cusips ?? [];
    for (const cusip of ids) byCusip.set(cusip, { cusip, ticker: null, sources: conflict, conflict: true, lookedUpAt });
  }
  for (const cusip of cusips) if (!byCusip.has(cusip)) byCusip.set(cusip, { cusip, ticker: null, sources: [], conflict: false, lookedUpAt });
  return [...byCusip.values()].sort((a, b) => a.cusip.localeCompare(b.cusip));
}

/**
 * CUSIPs that need a lookup: never looked up, or looked up with no answer more than
 * `retryNullAfterDays` ago (new listings appear in OpenFIGI and fails-to-deliver later).
 * A mapped or conflicted CUSIP is not looked up again: CUSIPs are stable.
 */
export function cusipsToLookUp(cusips, latestMapByCusip = new Map(), { now = new Date(), retryNullAfterDays = 90 } = {}) {
  return [...new Set(cusips)].filter((cusip) => {
    const row = latestMapByCusip.get(cusip);
    if (!row) return true;
    if (row.ticker || row.conflict) return false;
    return now.getTime() - Date.parse(row.lookedUpAt) > retryNullAfterDays * DAY;
  });
}

/**
 * Stored rows -> per-ticker quarters for deriveThirteenFEvidence, oldest first.
 * Uses the newest map row per CUSIP (mapped, not a conflict) and the newest computation per
 * (CUSIP, period). A ticker reached through two CUSIPs is left out: whose holdings would they be?
 */
export function quartersByTicker({ holdings = [], mapRows = [] }) {
  const latestMap = new Map();
  for (const row of mapRows) {
    const prev = latestMap.get(row.cusip);
    if (!prev || Date.parse(row.lookedUpAt) > Date.parse(prev.lookedUpAt)) latestMap.set(row.cusip, row);
  }
  const cusipsByTicker = new Map();
  for (const row of latestMap.values()) {
    if (!row.ticker || row.conflict) continue;
    if (!cusipsByTicker.has(row.ticker)) cusipsByTicker.set(row.ticker, new Set());
    cusipsByTicker.get(row.ticker).add(row.cusip);
  }
  const latestHolding = new Map();
  for (const row of holdings) {
    const key = `${row.cusip}|${row.periodOfReport}`;
    const prev = latestHolding.get(key);
    if (!prev || Date.parse(row.computedAt) > Date.parse(prev.computedAt)) latestHolding.set(key, row);
  }
  const byCusip = new Map();
  for (const row of latestHolding.values()) {
    if (!byCusip.has(row.cusip)) byCusip.set(row.cusip, []);
    byCusip.get(row.cusip).push(row);
  }
  const out = {};
  for (const [ticker, cusips] of [...cusipsByTicker.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (cusips.size !== 1) continue;
    const [cusip] = cusips;
    const rows = byCusip.get(cusip) ?? [];
    if (!rows.length) continue;
    out[ticker] = rows
      .map((row) => ({ periodEnd: row.periodOfReport, publishedAt: row.publishedAt, institutionalShares: Number(row.institutionalShares), positions: row.positions, cusip }))
      .sort((a, b) => a.periodEnd.localeCompare(b.periodEnd));
  }
  return out;
}
