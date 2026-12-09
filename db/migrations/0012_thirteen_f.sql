-- SEC Form 13F institutional holdings, aggregated per report period and CUSIP, plus the
-- CUSIP -> ticker map they are read through (mandate v3 category D: instOwnershipDir,
-- thirteenF). docs/roadmaps/13f-ingestion-plan.md, phase 3.
--
-- Append-only, like every research table: a recomputation (late filers or amendments in a
-- newer SEC data-set file) is a NEW row with a later computed_at; readers take the latest.
-- Research history only: isolated from the money, proposal, order and accounting paths.
-- Nothing reads these tables for scoring until a declared research release wires them in.

-- One row per SEC data-set file ingested (the 13F "filing window" ZIPs).
CREATE TABLE IF NOT EXISTS thirteen_f_files (
  name TEXT PRIMARY KEY,
  url TEXT NOT NULL,
  -- End of the filing window, parsed from the file name (YYYY-MM-DD).
  window_end DATE,
  downloaded_at TIMESTAMPTZ NOT NULL,
  bytes BIGINT NOT NULL,
  sha256 TEXT NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  infotable_rows BIGINT NOT NULL,
  -- Report periods found in the file and how many holding rows each contributed.
  periods JSONB NOT NULL
);

-- Institutional shares per (report period, CUSIP), summed over every included filing in
-- every ingested file (restatements replace, new-holdings amendments add).
CREATE TABLE IF NOT EXISTS thirteen_f_holdings (
  id TEXT PRIMARY KEY,
  cusip TEXT NOT NULL CHECK (cusip ~ '^[0-9A-Z]{8}[0-9]$'),
  period_of_report DATE NOT NULL,
  institutional_shares NUMERIC(24,0) NOT NULL CHECK (institutional_shares >= 0),
  positions INTEGER NOT NULL CHECK (positions >= 0),
  -- The data-set files this figure was computed from (names), newest last.
  source_files JSONB NOT NULL,
  -- When this system could first read the figure: the time the completing file was
  -- downloaded. Point-in-time reads (deriveThirteenFEvidence asOf) key on this.
  published_at TIMESTAMPTZ NOT NULL,
  computed_at TIMESTAMPTZ NOT NULL,
  content_hash TEXT NOT NULL UNIQUE CHECK (content_hash ~ '^[0-9a-f]{64}$')
);

CREATE INDEX IF NOT EXISTS thirteen_f_holdings_cusip_period_idx
  ON thirteen_f_holdings(cusip, period_of_report, computed_at DESC);

-- CUSIP -> ticker lookups. A ticker of NULL records "looked up, no unambiguous US common
-- stock" so it is not looked up again every run; a disagreement between OpenFIGI and the SEC
-- fails-to-deliver files is stored as a conflict and never used.
CREATE TABLE IF NOT EXISTS thirteen_f_cusip_map (
  id TEXT PRIMARY KEY,
  cusip TEXT NOT NULL CHECK (cusip ~ '^[0-9A-Z]{8}[0-9]$'),
  ticker TEXT,
  sources JSONB NOT NULL,
  conflict BOOLEAN NOT NULL DEFAULT FALSE,
  looked_up_at TIMESTAMPTZ NOT NULL,
  content_hash TEXT NOT NULL UNIQUE CHECK (content_hash ~ '^[0-9a-f]{64}$')
);

CREATE INDEX IF NOT EXISTS thirteen_f_cusip_map_cusip_idx
  ON thirteen_f_cusip_map(cusip, looked_up_at DESC);
CREATE INDEX IF NOT EXISTS thirteen_f_cusip_map_ticker_idx
  ON thirteen_f_cusip_map(ticker, looked_up_at DESC);
