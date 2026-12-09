import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";

import { buildZip } from "../lib/pitch-lab/xlsx-writer.js";
import { applyMigrations } from "../lib/pg/restore-drill.js";
import * as pgStore from "../lib/pg/thirteen-f-store.js";
import { cusipMapRows, cusipsToLookUp, dryRunVerdict, holdingRows, mergeAggregates, periodStats, periodsToStore, quartersByTicker } from "../lib/thirteen-f-ingest-core.js";
import { previewThirteenF, runThirteenFBackfill } from "../jobs/thirteen-f-backfill.js";

// ─── Dry-run verdict ─────────────────────────────────────────────────────────

const goodReport = () => ({
  status: "ok",
  dataSetFiles: { count: 12, namingStyle: "filing_window" },
  headers: { requiredPresent: true },
  filings: { filings: 9000, unknownAmendments: 3 },
  holdings: { periods: [{ period: "2026-09-30", cusips: 24000, positions: 3_100_000 }] },
  mapping: { openFigiKey: "present", cusipsLookedUp: 320, openFigiResolved: 300, openFigiErrors: [], agreement: { disagree: 2 } },
  samples: [62, 71, 66, 61, 38, 72, 70, 61, 69, null, null].map((pct, i) => ({ ticker: `T${i}`, cusip: i < 10 ? `00000000${i}` : null, ownershipPct: pct })),
  cost: { seconds: 240, peakMemoryMb: 310 },
});

test("a dry run that checks out is READY, and warnings alone do not block", () => {
  const verdict = dryRunVerdict(goodReport());
  assert.equal(verdict.verdict, "READY", verdict.reason);
  assert.ok(verdict.checks.every((c) => c.pass));
  const noKey = goodReport();
  noKey.mapping.openFigiKey = "absent (slower limits)";
  noKey.cost.seconds = 2000;
  const warned = dryRunVerdict(noKey);
  assert.equal(warned.verdict, "READY");
  assert.deepEqual(warned.checks.filter((c) => !c.pass).map((c) => [c.name, c.blocking]), [["openfigi_key", false], ["run_time", false]]);
});

test("NOT_READY names what failed: parse failure, double counting, mapping, memory", () => {
  assert.match(dryRunVerdict({ status: "failed", error: "SUBMISSION: missing required column(s) X" }).reason, /missing required column/);
  const doubled = goodReport();
  doubled.samples[0].ownershipPct = 190;
  assert.match(dryRunVerdict(doubled).reason, /ownership_plausible/);
  const fewCusips = goodReport();
  fewCusips.holdings.periods[0].cusips = 400;
  assert.match(dryRunVerdict(fewCusips).reason, /holdings_parsed/);
  const unmapped = goodReport();
  unmapped.samples.forEach((s, i) => { if (i < 5) s.cusip = null; });
  assert.match(dryRunVerdict(unmapped).reason, /sample_tickers_mapped: 5 of 11/);
  const conflicts = goodReport();
  conflicts.mapping.agreement.disagree = 40;
  assert.match(dryRunVerdict(conflicts).reason, /map_sources_agree/);
  const heavy = goodReport();
  heavy.cost.peakMemoryMb = 2400;
  assert.match(dryRunVerdict(heavy).reason, /memory_ok/);
});

// ─── Pure ingest decisions ───────────────────────────────────────────────────

test("only complete quarter-end periods are stored, newest first; late-filer stragglers are not", () => {
  const stats = [
    { period: "2026-06-30", positions: 3_000_000 }, { period: "2026-03-31", positions: 2_900_000 },
    { period: "2025-12-31", positions: 2_800_000 }, { period: "2025-09-30", positions: 40_000 },
    { period: "2026-05-15", positions: 2_000_000 }, { period: "2025-06-30", positions: 2_700_000 },
  ];
  assert.deepEqual(periodsToStore(stats, { count: 3 }), ["2026-06-30", "2026-03-31", "2025-12-31"]);
  assert.deepEqual(periodsToStore(stats, { count: 5 }), ["2026-06-30", "2026-03-31", "2025-12-31", "2025-06-30"]);
});

test("aggregates merge across files and thinly held CUSIPs are not stored", () => {
  const a = new Map([["2026-06-30", new Map([["111111111", { shares: 100, positions: 4 }], ["222222222", { shares: 5, positions: 1 }]])]]);
  const b = new Map([["2026-06-30", new Map([["111111111", { shares: 50, positions: 2 }]])], ["2026-03-31", new Map([["111111111", { shares: 90, positions: 6 }]])]]);
  const merged = mergeAggregates([a, b]);
  assert.deepEqual(merged.get("2026-06-30").get("111111111"), { shares: 150, positions: 6 });
  assert.deepEqual(periodStats(merged).map((p) => p.period), ["2026-06-30", "2026-03-31"]);
  const rows = holdingRows({ byPeriod: merged, periods: ["2026-06-30"], sourceFiles: ["f1"], publishedAt: "2026-12-01T00:00:00.000Z", computedAt: "2026-12-01T00:00:00.000Z", minPositions: 5 });
  assert.deepEqual(rows.map((r) => [r.cusip, r.institutionalShares, r.positions]), [["111111111", 150, 6]]);
});

test("CUSIP lookups are cached: mapped and conflicted never again, unanswered retried after 90 days", () => {
  const now = new Date("2026-12-09T00:00:00Z");
  const cache = new Map([
    ["111111111", { ticker: "AAA", conflict: false, lookedUpAt: "2026-01-01T00:00:00Z" }],
    ["222222222", { ticker: null, conflict: true, lookedUpAt: "2026-01-01T00:00:00Z" }],
    ["333333333", { ticker: null, conflict: false, lookedUpAt: "2026-11-01T00:00:00Z" }],
    ["444444444", { ticker: null, conflict: false, lookedUpAt: "2026-06-01T00:00:00Z" }],
  ]);
  assert.deepEqual(cusipsToLookUp(["111111111", "222222222", "333333333", "444444444", "555555555"], cache, { now }), ["444444444", "555555555"]);
});

test("stored rows become per-ticker quarters; the newest computation wins; ambiguous tickers are left out", () => {
  const map = cusipMapRows({
    cusips: ["111111111", "222222222", "333333333", "444444444", "555555555"],
    reconciled: { cusipByTicker: { AAA: { cusip: "111111111", sources: ["openfigi", "sec_ftd"] }, DUP: { cusip: "333333333", sources: ["openfigi"] } }, conflicts: [{ cusip: "222222222", openfigi: "BBB", sec_ftd: "BBX" }] },
    lookedUpAt: "2026-12-01T00:00:00.000Z",
  });
  assert.deepEqual(map.map((r) => [r.cusip, r.ticker, r.conflict]), [["111111111", "AAA", false], ["222222222", null, true], ["333333333", "DUP", false], ["444444444", null, false], ["555555555", null, false]]);
  // A later lookup maps a second CUSIP to DUP: DUP is now ambiguous and must not be read.
  const later = [...map, { cusip: "444444444", ticker: "DUP", sources: ["openfigi"], conflict: false, lookedUpAt: "2027-03-01T00:00:00.000Z" }];
  const h = (cusip, period, shares, computedAt) => ({ cusip, periodOfReport: period, institutionalShares: shares, positions: 9, publishedAt: computedAt, computedAt });
  const out = quartersByTicker({
    mapRows: later,
    holdings: [h("111111111", "2026-06-30", 100, "2026-12-01T00:00:00Z"), h("111111111", "2026-06-30", 120, "2027-01-01T00:00:00Z"), h("111111111", "2026-03-31", 90, "2026-12-01T00:00:00Z"), h("333333333", "2026-06-30", 5, "2026-12-01T00:00:00Z")],
  });
  assert.deepEqual(Object.keys(out), ["AAA"]);
  assert.deepEqual(out.AAA.map((q) => [q.periodEnd, q.institutionalShares]), [["2026-03-31", 90], ["2026-06-30", 120]]);
});

// ─── End to end on fakes, against a real (in-memory) Postgres ────────────────

const SUB = (rows) => ["ACCESSION_NUMBER\tFILING_DATE\tSUBMISSIONTYPE\tCIK\tPERIODOFREPORT", ...rows.map((r) => r.join("\t"))].join("\n");
const COVER = (rows) => ["ACCESSION_NUMBER\tREPORTCALENDARORQUARTER\tISAMENDMENT\tAMENDMENTNO\tAMENDMENTTYPE", ...rows.map((r) => r.join("\t"))].join("\n");
const INFO = (rows) => ["ACCESSION_NUMBER\tINFOTABLE_SK\tNAMEOFISSUER\tTITLEOFCLASS\tCUSIP\tVALUE\tSSHPRNAMT\tSSHPRNAMTTYPE\tPUTCALL", ...rows.map((r) => r.join("\t"))].join("\n");
const AAPL = "037833100";
const LUV = "844741108";

// Three filing windows, three quarters. Manager 2 files a restatement for Q1 in the NEXT window:
// across files, it must replace (not add to) the original.
function dataSets() {
  const holding = (acc, cusip, shares) => [acc, "1", "X", "COM", cusip, "1", String(shares), "SH", ""];
  return {
    "01sep2026-30nov2026_form13f.zip": buildZip([
      { name: "SUBMISSION.tsv", data: SUB([["C1", "10-NOV-2026", "13F-HR", "1", "30-SEP-2026"], ["C2", "12-NOV-2026", "13F-HR", "2", "30-SEP-2026"]]) },
      { name: "COVERPAGE.tsv", data: COVER([]) },
      { name: "INFOTABLE.tsv", data: INFO([holding("C1", AAPL, 7e9), holding("C2", AAPL, 3e9), holding("C1", LUV, 3e8), holding("C2", LUV, 1e8)]) },
    ]),
    "01jun2026-31aug2026_form13f.zip": buildZip([
      { name: "SUBMISSION.tsv", data: SUB([["B1", "10-AUG-2026", "13F-HR", "1", "30-JUN-2026"], ["B2", "12-AUG-2026", "13F-HR", "2", "30-JUN-2026"], ["A2R", "01-JUL-2026", "13F-HR/A", "2", "31-MAR-2026"]]) },
      { name: "COVERPAGE.tsv", data: COVER([["A2R", "31-MAR-2026", "Y", "1", "RESTATEMENT"]]) },
      { name: "INFOTABLE.tsv", data: INFO([holding("B1", AAPL, 6e9), holding("B2", AAPL, 3e9), holding("B1", LUV, 2e8), holding("B2", LUV, 1e8), holding("A2R", AAPL, 2.5e9), holding("A2R", LUV, 1e8)]) },
    ]),
    "01mar2026-31may2026_form13f.zip": buildZip([
      { name: "SUBMISSION.tsv", data: SUB([["A1", "10-MAY-2026", "13F-HR", "1", "31-MAR-2026"], ["A2", "12-MAY-2026", "13F-HR", "2", "31-MAR-2026"]]) },
      { name: "COVERPAGE.tsv", data: COVER([]) },
      { name: "INFOTABLE.tsv", data: INFO([holding("A1", AAPL, 6e9), holding("A2", AAPL, 9e9), holding("A1", LUV, 2e8), holding("A2", LUV, 5e8)]) },
    ]),
  };
}

function fakeFetch(files, { figi = { [AAPL]: "AAPL", [LUV]: "LUV" } } = {}) {
  const ftdZip = buildZip([{ name: "cnsfails202611b.txt", data: `SETTLEMENT DATE|CUSIP|SYMBOL|QUANTITY (FAILS)|DESCRIPTION|PRICE\n20261120|${AAPL}|AAPL|10|APPLE|230\n20261120|${LUV}|LUV|10|SOUTHWEST|30\n` }]);
  const calls = { openfigi: 0 };
  const ok = (body) => ({ ok: true, status: 200, text: async () => body, arrayBuffer: async () => body, json: async () => JSON.parse(body) });
  const fetchImpl = async (url, init = {}) => {
    if (url.endsWith("form-13f-data-sets")) return ok(Object.keys(files).map((n) => `<a href="/files/x/${n}">x</a>`).join(""));
    if (url.endsWith("fails-deliver-data")) return ok('<a href="/files/d/cnsfails202611b.zip">b</a>');
    if (url.endsWith("cnsfails202611b.zip")) return ok(ftdZip);
    const name = Object.keys(files).find((n) => url.endsWith(n));
    if (name) return ok(files[name]);
    if (url.includes("openfigi")) {
      calls.openfigi += 1;
      const jobs = JSON.parse(init.body);
      return { ok: true, json: async () => jobs.map((j) => (figi[j.idValue] ? { data: [{ ticker: figi[j.idValue], exchCode: "US", securityType: "Common Stock", marketSector: "Equity" }] } : { warning: "No identifier found." })) };
    }
    return { ok: false, status: 404 };
  };
  return { fetchImpl, calls };
}

async function migratedStore() {
  const db = new PGlite();
  await applyMigrations(db, new URL("../db/migrations", import.meta.url).pathname);
  const o = { pool: db };
  const bound = {
    listThirteenFFiles: () => pgStore.listThirteenFFiles(o),
    readLatestCusipMap: () => pgStore.readLatestCusipMap(o),
    thirteenFStatus: () => pgStore.thirteenFStatus(o),
    recordThirteenFFile: (file) => pgStore.recordThirteenFFile(file, o),
    writeThirteenFHoldings: (rows) => pgStore.writeThirteenFHoldings(rows, o),
    writeThirteenFCusipMap: (rows) => pgStore.writeThirteenFCusipMap(rows, o),
    readThirteenFRows: (args) => pgStore.readThirteenFRows(args, o),
  };
  return { db, store: bound };
}

test("backfill stores three quarters and the map; a rerun inserts nothing; refresh is a no-op when up to date", async () => {
  const { db, store } = await migratedStore();
  try {
    const files = dataSets();
    const { fetchImpl, calls } = fakeFetch(files);
    let tick = Date.parse("2026-12-09T15:00:00Z");
    const now = () => new Date((tick += 1000));
    const args = { env: { OPENFIGI_API_KEY: "test-key" }, fetchImpl, userAgent: "test", store, periods: 3, minPositions: 1, now, sleep: async () => {}, log: {} };

    const first = await runThirteenFBackfill(args);
    assert.equal(first.status, "ok", JSON.stringify(first.problems));
    assert.equal(first.scoresNothing, true);
    assert.deepEqual(first.periods.map((p) => p.period).sort(), ["2026-03-31", "2026-06-30", "2026-09-30"]);
    assert.equal(first.filings.restatements, 1);
    assert.deepEqual({ mapped: first.mapping.mapped, conflicts: first.mapping.conflicts }, { mapped: 2, conflicts: 0 });
    assert.equal(first.holdings.inserted, 6);

    const rows = quartersByTicker(await store.readThirteenFRows({ tickers: ["AAPL", "LUV"] }));
    // Q1: manager 2's restatement (2.5bn) replaced its original (9bn) across files: 6 + 2.5.
    assert.deepEqual(rows.AAPL.map((q) => [q.periodEnd, q.institutionalShares]), [["2026-03-31", 8.5e9], ["2026-06-30", 9e9], ["2026-09-30", 10e9]]);
    assert.deepEqual(rows.LUV.map((q) => q.institutionalShares), [3e8, 3e8, 4e8]);

    const again = await runThirteenFBackfill(args);
    assert.equal(again.holdings.inserted, 0, "same files, same totals: nothing new");
    assert.equal(again.mapping.lookedUp, 0, "mapped CUSIPs are cached");
    assert.equal(calls.openfigi, 1);

    const refresh = await runThirteenFBackfill({ ...args, onlyIfNew: true });
    assert.equal(refresh.status, "up_to_date");

    const status = await store.thirteenFStatus();
    assert.deepEqual(status.periods.map((p) => [p.period, p.cusips]), [["2026-09-30", 2], ["2026-06-30", 2], ["2026-03-31", 2]]);
    assert.deepEqual(status.map, { mapped: 2, conflicts: 0, unanswered: 0 });

    // What the two mandate metrics would read (nothing is scored).
    const facts = (vals) => ({ facts: { "us-gaap": { CommonStockSharesOutstanding: { units: { shares: Object.entries(vals).map(([end, val]) => ({ end, val, filed: "2026-11-01", form: "10-Q" })) } } } } });
    const preview = await previewThirteenF({
      tickers: ["AAPL", "NOPE"], store, asOf: "2026-12-10T00:00:00.000Z",
      getCompanyFacts: async (t) => (t === "AAPL" ? facts({ "2026-06-30": 15e9, "2026-09-30": 15e9 }) : null),
    });
    const aapl = preview.find((p) => p.ticker === "AAPL");
    assert.equal(aapl.ownershipPct, 66.7);
    assert.equal(aapl.ownershipChangePoints, 6.7);
    assert.equal(aapl.latestQuarterChangePct, 11.1);
    assert.equal(aapl.unavailableReason, null);
    assert.equal(preview.find((p) => p.ticker === "NOPE").unavailableReason, "fewer than two published 13F quarters");
  } finally {
    await db.close();
  }
});

test("a CUSIP the two sources disagree on is stored as a conflict and never read", async () => {
  const { db, store } = await migratedStore();
  try {
    const { fetchImpl } = fakeFetch(dataSets(), { figi: { [AAPL]: "AAPL", [LUV]: "LUVV" } });
    const summary = await runThirteenFBackfill({ env: {}, fetchImpl, userAgent: "test", store, periods: 3, minPositions: 1, sleep: async () => {}, log: {} });
    assert.equal(summary.mapping.conflicts, 1);
    const rows = quartersByTicker(await store.readThirteenFRows({ tickers: null }));
    assert.deepEqual(Object.keys(rows), ["AAPL"]);
  } finally {
    await db.close();
  }
});

test("13F storage stays off the money path, out of scoring and unscheduled", () => {
  for (const file of ["../jobs/thirteen-f-backfill.js", "../lib/thirteen-f-ingest-core.js", "../lib/pg/thirteen-f-store.js"]) {
    const src = readFileSync(new URL(file, import.meta.url), "utf8");
    const imports = [...src.matchAll(/from ["']([^"']+)["']/g)].map((m) => m[1]);
    for (const spec of imports) {
      assert.ok(!/redis|proposal|ledger|broker|order|telegram|robinhood|mandate-scor|mandate-evidence|pitch-lab/.test(spec), `${file} must not import ${spec}`);
      if (/\/pg\//.test(spec)) assert.match(spec, /thirteen-f-store|pg\/client/, `${file} may only use the 13F store`);
    }
  }
  for (const file of ["../scheduler.js", "../pitch-lab-scheduler.js", "../jobs/mandate-scoring.js", "../lib/pitch-lab/daily-runner.js"]) {
    assert.doesNotMatch(readFileSync(new URL(file, import.meta.url), "utf8"), /thirteen-f-backfill|thirteen-f-store/, `${file} must not read 13F storage in this release`);
  }
});
