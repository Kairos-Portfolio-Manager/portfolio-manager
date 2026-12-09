/**
 * Append-only 13F storage (db/migrations/0012_thirteen_f.sql).
 *
 * Writes are idempotent: each row's identity hash covers its content, so re-running a
 * backfill on the same files inserts nothing, while a recomputation with different totals
 * (late filers, amendments) is a new row. Readers take the newest row per key.
 * Research history only: never imported by proposal, order or accounting code.
 */
import { contentHash } from "../research-version.js";
import { getPool, pgConfigured } from "./client.js";

const CUSIP_RE = /^[0-9A-Z]{8}[0-9]$/;

function resolvePool(pool) {
  if (pool) return pool;
  if (!pgConfigured()) throw new Error("DATABASE_URL is not configured: 13F storage is unavailable.");
  return getPool();
}
const query = (options, text, params) => (options.client ? options.client.query(text, params) : resolvePool(options.pool).query(text, params));
const iso = (v) => (v instanceof Date ? v.toISOString() : String(v));
const day = (v) => (v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));
function requireCusip(value) {
  const cusip = String(value ?? "").trim().toUpperCase();
  if (!CUSIP_RE.test(cusip)) throw new TypeError(`not a CUSIP: ${value}`);
  return cusip;
}

export function thirteenFStoreConfigured({ pool } = {}) {
  return Boolean(pool) || pgConfigured();
}

export async function recordThirteenFFile(file, options = {}) {
  const result = await query(options, `
    INSERT INTO thirteen_f_files (name, url, window_end, downloaded_at, bytes, sha256, infotable_rows, periods)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
    ON CONFLICT (name) DO NOTHING
    RETURNING name
  `, [file.name, file.url, file.windowEnd ?? null, file.downloadedAt, file.bytes, file.sha256, file.infotableRows, JSON.stringify(file.periods ?? [])]);
  return { inserted: result?.rowCount ?? result?.rows?.length ?? 0 };
}

export async function listThirteenFFiles(options = {}) {
  const result = await query(options, "SELECT name, window_end, downloaded_at, infotable_rows, periods FROM thirteen_f_files ORDER BY window_end DESC NULLS LAST, name", []);
  return (result?.rows ?? []).map((row) => ({ name: row.name, windowEnd: row.window_end ? day(row.window_end) : null, downloadedAt: iso(row.downloaded_at), infotableRows: Number(row.infotable_rows), periods: row.periods }));
}

/** Insert holdings in chunks; identical rows (same content) are skipped. */
export async function writeThirteenFHoldings(rows, options = {}, { chunkSize = 1000 } = {}) {
  let inserted = 0;
  for (let i = 0; i < rows.length; i += chunkSize) {
    const chunk = rows.slice(i, i + chunkSize).map((row) => {
      const cusip = requireCusip(row.cusip);
      const identity = { cusip, periodOfReport: row.periodOfReport, institutionalShares: row.institutionalShares, positions: row.positions, sourceFiles: row.sourceFiles };
      const hash = contentHash(identity);
      return [`tfh_${hash.slice(0, 32)}`, cusip, row.periodOfReport, String(row.institutionalShares), row.positions, JSON.stringify(row.sourceFiles), row.publishedAt, row.computedAt, hash];
    });
    const values = chunk.map((_, r) => `(${Array.from({ length: 9 }, (__, c) => `$${r * 9 + c + 1}`).join(", ")})`).join(", ");
    const result = await query(options, `
      INSERT INTO thirteen_f_holdings (id, cusip, period_of_report, institutional_shares, positions, source_files, published_at, computed_at, content_hash)
      VALUES ${values}
      ON CONFLICT DO NOTHING
      RETURNING id
    `, chunk.flat());
    inserted += result?.rowCount ?? result?.rows?.length ?? 0;
  }
  return { attempted: rows.length, inserted };
}

export async function writeThirteenFCusipMap(rows, options = {}) {
  let inserted = 0;
  for (const row of rows) {
    const cusip = requireCusip(row.cusip);
    const ticker = row.ticker ? String(row.ticker).toUpperCase() : null;
    const hash = contentHash({ cusip, ticker, sources: row.sources, conflict: Boolean(row.conflict), lookedUpAt: row.lookedUpAt });
    const result = await query(options, `
      INSERT INTO thirteen_f_cusip_map (id, cusip, ticker, sources, conflict, looked_up_at, content_hash)
      VALUES ($1, $2, $3, $4, $5, $6, $7)
      ON CONFLICT DO NOTHING
      RETURNING id
    `, [`tfm_${hash.slice(0, 32)}`, cusip, ticker, JSON.stringify(row.sources ?? []), Boolean(row.conflict), row.lookedUpAt, hash]);
    inserted += result?.rowCount ?? result?.rows?.length ?? 0;
  }
  return { attempted: rows.length, inserted };
}

/** Newest map row per CUSIP: Map<cusip, { cusip, ticker, conflict, lookedUpAt }>. */
export async function readLatestCusipMap(options = {}) {
  const result = await query(options, `
    SELECT DISTINCT ON (cusip) cusip, ticker, conflict, sources, looked_up_at
    FROM thirteen_f_cusip_map
    ORDER BY cusip, looked_up_at DESC
  `, []);
  return new Map((result?.rows ?? []).map((row) => [row.cusip, { cusip: row.cusip, ticker: row.ticker, conflict: row.conflict, sources: row.sources, lookedUpAt: iso(row.looked_up_at) }]));
}

/** Holdings and map rows for some tickers (all when `tickers` is null), as quartersByTicker takes them. */
export async function readThirteenFRows({ tickers = null } = {}, options = {}) {
  const map = [...(await readLatestCusipMap(options)).values()];
  const wanted = tickers == null ? null : new Set(tickers.map((t) => String(t).toUpperCase()));
  const mapRows = map.filter((row) => row.ticker && !row.conflict && (!wanted || wanted.has(row.ticker)));
  const cusips = mapRows.map((row) => row.cusip);
  if (!cusips.length) return { holdings: [], mapRows };
  const result = await query(options, `
    SELECT cusip, period_of_report, institutional_shares, positions, published_at, computed_at
    FROM thirteen_f_holdings
    WHERE cusip = ANY($1)
  `, [cusips]);
  const holdings = (result?.rows ?? []).map((row) => ({
    cusip: row.cusip,
    periodOfReport: day(row.period_of_report),
    institutionalShares: Number(row.institutional_shares),
    positions: row.positions,
    publishedAt: iso(row.published_at),
    computedAt: iso(row.computed_at),
  }));
  return { holdings, mapRows };
}

/** Counts for the status command. */
export async function thirteenFStatus(options = {}) {
  const periods = await query(options, `
    SELECT period_of_report, COUNT(DISTINCT cusip) AS cusips, MAX(published_at) AS published_at
    FROM thirteen_f_holdings GROUP BY period_of_report ORDER BY period_of_report DESC
  `, []);
  const map = await query(options, `
    SELECT COUNT(*) FILTER (WHERE ticker IS NOT NULL AND NOT conflict) AS mapped,
           COUNT(*) FILTER (WHERE conflict) AS conflicts,
           COUNT(*) FILTER (WHERE ticker IS NULL AND NOT conflict) AS unanswered
    FROM (SELECT DISTINCT ON (cusip) cusip, ticker, conflict FROM thirteen_f_cusip_map ORDER BY cusip, looked_up_at DESC) latest
  `, []);
  return {
    periods: (periods?.rows ?? []).map((row) => ({ period: day(row.period_of_report), cusips: Number(row.cusips), publishedAt: iso(row.published_at) })),
    map: Object.fromEntries(Object.entries(map?.rows?.[0] ?? {}).map(([k, v]) => [k, Number(v)])),
  };
}
