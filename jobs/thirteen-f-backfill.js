/**
 * 13F ingest — stores SEC 13F holdings and the CUSIP map in Postgres. SCORES NOTHING:
 * no scorer, Pitch Lab path or peer table reads these tables until a declared research
 * release wires them in. Not scheduled.
 *
 *   node jobs/thirteen-f-backfill.js backfill [--periods=3] [--min-positions=5]
 *       Downloads the newest data-set files covering the last N complete report periods,
 *       totals holdings across them (restatements replace, new-holdings amendments add),
 *       maps CUSIPs to tickers (cached; OpenFIGI cross-checked with SEC fails-to-deliver) and
 *       stores both. Re-running on the same files inserts nothing.
 *   node jobs/thirteen-f-backfill.js refresh [--periods=3]
 *       The same, only when the SEC has published a data-set file not yet stored; else a no-op.
 *   node jobs/thirteen-f-backfill.js status
 *       Stored periods, CUSIP counts, map counts.
 *   node jobs/thirteen-f-backfill.js preview [--tickers=AAPL,MSFT]
 *       What the two mandate metrics WOULD read for these tickers (deriveThirteenFEvidence on
 *       the stored quarters + EDGAR shares outstanding). Prints only; scores nothing.
 *
 * Run `node jobs/thirteen-f-ingest.js dry-run` first: store only when its verdict is READY.
 */
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { CONCEPTS, instantSeries } from "../lib/edgar-facts.js";
import { mergeFtdMaps, parseFailsToDeliver, reconcileCusipMap, resolveTickersForCusips } from "../lib/cusip-map.js";
import { deriveThirteenFEvidence } from "../lib/thirteen-f.js";
import { cusipMapRows, cusipsToLookUp, holdingRows, mergeAggregates, periodStats, periodsToStore, quartersByTicker } from "../lib/thirteen-f-ingest-core.js";
import { REQUIRED_COLUMNS, aggregateInfotable, includedAccessions, listDataSetFiles, parseSmallTsv } from "../lib/thirteen-f-stream.js";
import { findZipEntry, listZipEntries, readZipEntryText, zipEntryLines } from "../lib/zip-stream.js";
import { DEFAULT_SAMPLE_TICKERS, FTD_PAGE, THIRTEEN_F_PAGE, download, fetchText, listFtdFiles } from "./thirteen-f-ingest.js";
import * as defaultStore from "../lib/pg/thirteen-f-store.js";

async function sha256File(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

/**
 * @returns {Promise<object>} a summary (also printed by the CLI)
 */
export async function runThirteenFBackfill({
  env = process.env,
  fetchImpl = fetch,
  userAgent,
  store = defaultStore,
  periods = 3,
  minPositions = 5,
  onlyIfNew = false,
  now = () => new Date(),
  sleep,
  log = console,
} = {}) {
  const started = Date.now();
  const ua = userAgent ?? (await import("../lib/edgar.js")).SEC_USER_AGENT;
  const apiKey = env.OPENFIGI_API_KEY?.trim() || null;
  const summary = { status: "ok", scoresNothing: true, problems: [] };
  const files = listDataSetFiles(await fetchText(THIRTEEN_F_PAGE, { fetchImpl, userAgent: ua }));
  if (!files.length) throw new Error("no 13F data-set files on the SEC page (layout changed?)");
  const stored = new Set((await store.listThirteenFFiles()).map((f) => f.name.toLowerCase()));
  if (onlyIfNew && stored.has(files[0].name.toLowerCase())) {
    summary.status = "up_to_date";
    summary.newestFile = files[0].name;
    log.log?.(`[13F] refresh: ${files[0].name} already stored; nothing to do`);
    return summary;
  }
  // One filing window per quarter, roughly: N complete periods need about N+1 windows.
  const chosen = files.slice(0, periods + 1);
  summary.files = chosen.map((f) => f.name);
  const dir = await mkdtemp(path.join(tmpdir(), "pm-13f-ingest-"));
  try {
    // 1. Download every chosen file; amendments are resolved across all of them at once.
    const local = [];
    const submissions = [];
    const coverpages = [];
    for (const file of chosen) {
      const zipPath = path.join(dir, file.name);
      const bytes = await download(file.url, zipPath, { fetchImpl, userAgent: ua });
      const downloadedAt = now().toISOString();
      const entries = await listZipEntries(zipPath);
      const entry = (name) => findZipEntry(entries, name) ?? (() => { throw new Error(`${file.name} is missing ${name}`); })();
      submissions.push(...parseSmallTsv(await readZipEntryText(zipPath, entry("SUBMISSION.tsv")), REQUIRED_COLUMNS.SUBMISSION, "SUBMISSION").rows);
      coverpages.push(...parseSmallTsv(await readZipEntryText(zipPath, entry("COVERPAGE.tsv")), REQUIRED_COLUMNS.COVERPAGE, "COVERPAGE").rows);
      local.push({ file, zipPath, bytes, downloadedAt, infotable: entry("INFOTABLE.tsv"), sha256: await sha256File(zipPath) });
    }
    const { included, stats } = includedAccessions(submissions, coverpages);
    summary.filings = { ...stats, includedFilings: included.size };

    // 2. Stream each INFOTABLE once.
    const perFile = [];
    for (const item of local) {
      const aggregate = await aggregateInfotable(zipEntryLines(item.zipPath, item.infotable), included);
      perFile.push({ ...item, aggregate });
    }
    const merged = mergeAggregates(perFile.map((f) => f.aggregate.byPeriod));
    const allPeriods = periodStats(merged);
    const keep = periodsToStore(allPeriods, { count: periods });
    summary.periods = allPeriods.filter((p) => keep.includes(p.period));
    if (keep.length < periods) summary.problems.push(`only ${keep.length} complete report period(s) found in ${chosen.length} files (wanted ${periods})`);

    // 3. Map CUSIPs (cached; a mapped CUSIP is never looked up again).
    const heldCusips = [...new Set(keep.flatMap((p) => [...(merged.get(p) ?? new Map()).entries()].filter(([, e]) => e.positions >= minPositions).map(([c]) => c)))];
    const cached = await store.readLatestCusipMap();
    const pending = cusipsToLookUp(heldCusips, cached, { now: now() });
    const ftdMaps = [];
    for (const ftd of listFtdFiles(await fetchText(FTD_PAGE, { fetchImpl, userAgent: ua })).slice(0, 2)) {
      const ftdZip = path.join(dir, ftd.name);
      await download(ftd.url, ftdZip, { fetchImpl, userAgent: ua });
      for (const entry of await listZipEntries(ftdZip)) ftdMaps.push(parseFailsToDeliver(await readZipEntryText(ftdZip, entry)));
    }
    const ftd = mergeFtdMaps(ftdMaps);
    const figi = await resolveTickersForCusips(pending, { fetchImpl, apiKey, ...(sleep ? { sleep } : {}) });
    // Failed batches are left out entirely, so the next run retries them.
    const answered = pending.filter((cusip) => cusip in figi.tickerByCusip);
    const reconciled = reconcileCusipMap({
      figi: Object.fromEntries(answered.map((cusip) => [cusip, figi.tickerByCusip[cusip]])),
      ftd: new Map(answered.filter((cusip) => ftd.has(cusip)).map((cusip) => [cusip, ftd.get(cusip)])),
    });
    // A ticker reached through two CUSIPs is left out when read (quartersByTicker).
    const lookedUpAt = now().toISOString();
    const mapRows = cusipMapRows({ cusips: answered, reconciled, lookedUpAt });
    const mapWrite = await store.writeThirteenFCusipMap(mapRows);
    summary.mapping = {
      openFigiKey: apiKey ? "present" : "absent (slower)",
      heldCusips: heldCusips.length,
      alreadyCached: heldCusips.length - pending.length,
      lookedUp: pending.length,
      unanswered: pending.length - answered.length,
      mapped: mapRows.filter((r) => r.ticker).length,
      conflicts: mapRows.filter((r) => r.conflict).length,
      inserted: mapWrite.inserted,
    };
    if (figi.errors.length) summary.problems.push(`OpenFIGI: ${figi.errors.length} failed batch(es); those CUSIPs are retried next run`);

    // 4. Store holdings, then the files (a file row means "fully ingested").
    const publishedAt = perFile.map((f) => f.downloadedAt).sort().at(-1);
    const rows = holdingRows({ byPeriod: merged, periods: keep, sourceFiles: chosen.map((f) => f.name).reverse(), publishedAt, computedAt: now().toISOString(), minPositions });
    const holdingsWrite = await store.writeThirteenFHoldings(rows);
    summary.holdings = { rows: rows.length, inserted: holdingsWrite.inserted };
    for (const item of perFile) {
      await store.recordThirteenFFile({
        name: item.file.name, url: item.file.url, windowEnd: item.file.sortKey ?? null, downloadedAt: item.downloadedAt,
        bytes: item.bytes, sha256: item.sha256, infotableRows: item.aggregate.rows, periods: periodStats(item.aggregate.byPeriod).slice(0, 12),
      });
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  if (summary.problems.length) summary.status = "ok_with_problems";
  summary.seconds = Math.round((Date.now() - started) / 100) / 10;
  summary.peakMemoryMb = Math.round(process.memoryUsage().rss / 1048576);
  log.log?.(`[13F] ${onlyIfNew ? "refresh" : "backfill"} ${summary.status}: ${summary.periods?.map((p) => p.period).join(", ")} — ${summary.holdings?.inserted ?? 0} holding rows, ${summary.mapping?.mapped ?? 0} CUSIPs newly mapped, ${summary.seconds}s. Scores nothing.`);
  return summary;
}

/** What instOwnershipDir / thirteenF would read for some tickers right now. Prints only. */
export async function previewThirteenF({ tickers = DEFAULT_SAMPLE_TICKERS, store = defaultStore, getCompanyFacts, asOf = new Date().toISOString() } = {}) {
  const companyFacts = getCompanyFacts ?? (await import("../lib/edgar.js")).fetchCompanyFacts;
  const quarters = quartersByTicker(await store.readThirteenFRows({ tickers }));
  const out = [];
  for (const ticker of tickers.map((t) => t.toUpperCase())) {
    const q = quarters[ticker] ?? [];
    let shares = [];
    try {
      const facts = await companyFacts(ticker);
      shares = facts ? instantSeries(facts, CONCEPTS.sharesOutstanding, "shares") : [];
    } catch (error) {
      out.push({ ticker, error: `shares outstanding: ${error.message}` });
      continue;
    }
    const evidence = deriveThirteenFEvidence({ quarters: q, sharesOutstanding: shares, asOf });
    const pct = (v) => (Number.isFinite(v) ? Math.round(v * 10) / 10 : null);
    out.push({
      ticker,
      quarters: q.map((x) => `${x.periodEnd}: ${x.institutionalShares} sh, ${x.positions} positions`),
      ownershipPct: pct(evidence._latestOwnershipPct),
      ownershipChangePoints: pct(evidence.instOwnershipDir?.ownershipChangePoints),
      latestQuarterChangePct: pct(evidence.thirteenF?.latestQuarterChangePct),
      priorQuarterChangePct: pct(evidence.thirteenF?.priorQuarterChangePct),
      clearMultiQuarterAccumulation: evidence.instOwnershipDir?.clearMultiQuarterAccumulation ?? null,
      unavailableReason: evidence.unavailableReason,
    });
  }
  return out;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  await import("dotenv/config");
  const args = process.argv.slice(2);
  const [task] = args.filter((a) => !a.startsWith("--"));
  const flag = (name) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
  const periods = Number(flag("periods")) || 3;
  try {
    if (task === "backfill" || task === "refresh") {
      const summary = await runThirteenFBackfill({ periods, minPositions: Number(flag("min-positions")) || 5, onlyIfNew: task === "refresh" });
      console.log(JSON.stringify(summary, null, 2));
    } else if (task === "status") {
      console.log(JSON.stringify(await defaultStore.thirteenFStatus(), null, 2));
    } else if (task === "preview") {
      const tickers = flag("tickers")?.split(",").map((t) => t.trim()).filter(Boolean);
      console.log(JSON.stringify(await previewThirteenF(tickers?.length ? { tickers } : {}), null, 2));
    } else {
      console.error("usage: node jobs/thirteen-f-backfill.js backfill|refresh [--periods=3] | status | preview [--tickers=AAPL,MSFT]   (stores 13F; scores nothing)");
      process.exitCode = 1;
    }
  } catch (error) {
    console.error(`[13F] ${task} failed: ${error.message}`);
    process.exitCode = 1;
  } finally {
    const { closePool } = await import("../lib/pg/client.js");
    await closePool().catch(() => {});
  }
}
