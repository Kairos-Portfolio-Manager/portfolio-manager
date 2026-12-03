# Pitch Lab — conviction & metric attribution framework

**Status:** built, runnable locally, **not deployed.** The daily loop exists (see "Daily loop") but is
off unless `PITCH_LAB_ENABLED=1` and is not part of `scheduler.js`. Paper only.
Nothing in `lib/pitch-lab/` creates a proposal or calls a broker. Production
records are canonical, append-only Postgres rows; Redis carries peer/candidate
inputs plus namespaced completion, Telegram-dedupe, and report projections.
Plan context:
`docs/roadmaps/AGENT-ONE-PITCH-LAB-PLAN.md` (sections 3–5 are what this implements).

## The question it answers

> Over a given time period, how much did Agent One's **conviction** rating — and
> each **metric** behind a pitch — actually go with beating the market? Positive,
> negative, or no detectable effect, and how sure are we?

## How it works

```
Agent One ──► pitch record ──► Postgres pitch_lab_pitches      (append-only)
                              │
       market prices ──► grading at 5/10/20 trading days ──► pitch_lab_outcomes (append-only)
                              │
                         analysis ──► report.json  ──► website
                                  └─► report.html  (preview of the website view)
```

| Piece | File | What it does |
|---|---|---|
| Metric catalog | `lib/pitch-lab/features.js` | The fixed list recorded on **every** pitch: the mandate's 9 fundamentals (ids from `config/scoring/mandate-v2.js`) + 6 price features (incl. `atrBelow20dHigh`: how many ATRs below the 20-day high) + company size. Missing = recorded as missing, never filled. |
| Pitch record | `lib/pitch-lab/pitch.js` | Validates and freezes a pitch. **Rejects any pitch without a rationale** (thesis ≥ 40 chars, ≥ 1 reason, ≥ 1 risk), conviction outside integer 1–10 (pitch v3; older v1/v2 pitches keep their 1–5 scale and are never rescaled), unknown metric ids, or any data timestamp after the pitch time (look-ahead). Buy-only. Content-hash id. |
| Mandate Score | `lib/pitch-lab/score-breakdown.js` | Pure. The mandate's points table applied to the pitch's stored peer percentiles, on a /10 scale (Agent One: A 2.5 · B 3 · C 3 · D 1.5). Missing is never zero: score = points earned ÷ points scorable × 10, and coverage always travels with it. Computed by code in `buildPitch`; a supplied breakdown that doesn't match is rejected. **The model never sees it.** |
| Model contract | `lib/pitch-lab/pitch-prompt.js` | Prompt + JSON schema for Agent One. The **model supplies only judgment** (conviction on a fixed rubric, rationale whose reasons cite metric ids). The **system supplies every number**, so the model cannot invent the data it is graded on. |
| Grading | `lib/pitch-lab/grading.js` | Entry = first close after the pitch; exit = close N trading sessions later; success = return after round-trip costs **minus** the benchmark (SPY) over the same sessions. |
| Analysis | `lib/pitch-lab/analysis.js` | Per time period × holding period: conviction and per-metric correlation factors with uncertainty. |
| Schedule | `lib/pitch-lab/schedule.js` | Next weekly report (Sat 10:00 ET) and Mandate Review (**19:40 ET on the week's last trading day**: Friday, or earlier when Friday is a market holiday; one hour after that day's 18:40 run. Period = that day as YYYY-MM-DD — reviews from 2026-11-14 carry their Saturday, older ones their YYYY-MM month). The snapshot also carries `performers`: best/worst 5 pitches by raw return over their longest matured holding period. |
| Weekly matrix | `lib/pitch-lab/weekly-matrix.js` | Pure. The nine mandate metrics week by week (see "Weekly matrix"): per-week and aggregate correlation with excess return, weekly tally, consistency score, top-vs-bottom spread, and the weaker/stronger-than-the-others test. Carried on the report as `weeklyMatrix`. |
| Review adjustments | `lib/pitch-lab/mandate-adjustments.js` | Pure. Turns the matrix into a suggested weight change in bps per metric (see "Mandate Review adjustments"). Never imports the mandate config; the weights are a parameter. |
| Metric ideas | `lib/pitch-lab/metric-candidates.js` | Pure. Soft suggestions about the metric list: recorded features worth adding, mandate metrics with no data / no effect / a backwards effect / overlap with another. On the review as `metricCandidates`. |
| Revisions shadow | `lib/pitch-lab/vendor-revisions.js` | Pure. Yahoo's own 30-day EPS consensus change vs the one we measure from our snapshots (same period, 25-40 days apart); on the report and review as `vendorRevisionShadow`. **Never scored**: evidence for whether the mandate's 30-day own-history rule could safely use the vendor figure. |
| Consensus collector | `lib/pitch-lab/consensus-plan.js` + `runPitchLabConsensusCollect` | Daily 07:10 ET (flag `PITCH_LAB_CONSENSUS_COLLECT=1`): observes consensus for Agent One's pool so estimate revisions and revenue beat have history. See "Data coverage". |
| Review export | `lib/pitch-lab/review-export.js`, `xlsx-writer.js`, `review-export-files.js` | The review as a spreadsheet: one `.xlsx` (dependency-free writer) plus a `.csv` per tab. Only `review-export-files.js` touches disk. |
| Dashboard snapshot | `lib/pitch-lab/dashboard-snapshot.js` | Small `pitch-lab.snapshot.v2` payload for the website status page (schedule, recent pitches with excess returns, per-pitch Mandate Score breakdown, legacy conviction mixes). |
| Review history | `lib/pitch-lab-review-publisher.js` | Publishes each Mandate Review to `pitchlab:mandate-review:<id>` plus the `pitchlab:mandate-reviews` index (CLI task `review-history`). `node jobs/pitch-lab-daily.js snapshot` republishes the website snapshot on demand. |
| Statistics | `lib/pitch-lab/stats.js` | Spearman, clustered regression, cluster bootstrap, t-distribution, Benjamini–Hochberg. Pure, no dependencies. |
| Storage | `lib/pg/pitch-lab-store.js` + migration `0010` | Canonical Postgres selections, pitches, and outcomes. Unique constraints refuse duplicates; database triggers reject update/delete. `lib/pitch-lab/store.js` remains the local demo/test adapter. |
| Peer ranks | `lib/pitch-lab/peer-rank.js` | Pure. Ranks each of the 9 mandate metrics against the company's industry peers (see below). |
| Peer bridge | `lib/pitch-lab-peer-bridge.js` | Reads `pm:peer-metrics` and (flag-gated) files peer-coverage requests. It is kept outside the pure analysis modules. |
| Preview | `lib/pitch-lab/render-html.js` | Self-contained HTML view of a report. |
| CLI | `scripts/pitch-lab.js` | `demo`, `record`, `grade`, `analyze`, `coverage`, `review-export` (local store, or `--demo`). |
| Selection | `lib/pitch-lab/selection.js` | Pure daily pick: 10 ranked + 5 random from Agent One's screened catalog; writes a per-date receipt. |
| Daily runner | `lib/pitch-lab/daily-runner.js` | Orchestration with every dependency injected: draw → pitch each name → append. |
| Grade runner | `lib/pitch-lab/grade-runner.js` | Grades matured pitches; shared by the CLI and the daily job. |
| Jobs | `jobs/pitch-lab-daily.js` | Real wiring: budgeted model call, Telegram, catalog read. `daily` / `grade` / `report` / `mandate-review` / `review-history` / `snapshot` / `review-export` (spreadsheet from Postgres; reads only). |
| Scheduler | `pitch-lab-scheduler.js` | Separate PM2 process with its own cron. |
| Peer dry run | `scripts/pitch-lab-peer-check.js` | One-ticker check of peer coverage against the real peer table (run on the Jetson). Records nothing. |

## Running it

```bash
npm run pitch-lab -- demo                 # synthetic data, no network, no keys → data/pitch-lab/demo/report.html
npm run pitch-lab -- record my-pitch.json # one pitch object or an array (see docs/examples/pitch-lab-example-pitch.json)
npm run pitch-lab -- grade                # needs Yahoo access; grades every pitch whose horizon has passed
npm run pitch-lab -- analyze              # writes data/pitch-lab/report.json + report.html
npm run pitch-lab -- coverage             # fill rates: how often each metric was peer-ranked, and why not
node scripts/pitch-lab-peer-check.js NET  # dry run: fetch like the scan, rank against the live peer table (Jetson)
```

The local CLI uses JSONL for demos and offline inspection. Scheduled jobs require
`DATABASE_URL` and use Postgres. CLI options: `--dir=` (or `PITCH_LAB_DIR`), `--horizons=5,10,20`, `--benchmark=SPY`,
`--cost=0.001` (per side). The demo plants known effects (conviction +, revenue
growth +, forward P/E −, everything else noise) and the analysis recovers them —
that is also a test (`tests/pitch-lab.test.js`).

## Peer-relative metrics

A raw number ("revenue growth 27%") says nothing about whether that is strong *for
its industry*. Every pitch therefore also records, for each of the nine mandate
metrics, where the company sits among its industry peers at pitch time.

- **Same maths as the main pipeline.** The peer set comes from `resolvePeerSet`
  (industry first, widening to sector when the industry has fewer than 8 data-complete
  peers) and the rank from `percentileRank`, using Agent One's own metric directions
  (`config/scoring/mandate-v2.js` — a *lower* forward P/E is better). No second
  implementation.
- **Percentile = share of peers the company beats**, 0–1, direction-adjusted, so 0.9
  always means "better than 90% of peers".
- **A rank is only recorded when at least 8 peers have a value for that metric.**
  Otherwise the status says why and the percentile is null. Statuses:
  `ranked`, `thin_peers`, `no_peers`, `missing_value` (the company's own value is
  missing), `peer_data_unavailable` (the peer table could not be read — an outage is
  never confused with "no peers"). Nothing is filled in or guessed.
- **No look-ahead.** Peer rows stamped after the pitch time, and legacy rows without a
  full-instant retrieval timestamp, are ignored (counted in `excludedPeers`).
  `peerDataAsOf` records the newest peer row used, and validation rejects one after
  the pitch.
- **Only the nine mandate fundamentals are ranked.** Peer rows carry no price or
  market-cap fields, so those five features stay raw-only.
- **The model sees the ranks.** The prompt (`pitch-lab.prompt.v2`) shows each rank (or
  "unavailable") and forbids describing a metric as above or below peers unless one is
  listed.
- **The analysis tests ranks as their own family** (`peerMetrics` per horizon, with its
  own Benjamini–Hochberg correction), next to the raw metrics. Old pitches without a
  `peers` block simply count as missing there.
- **Why a raw value is missing is recorded** (`missingReason` on each feature):
  `not_supplied_to_pitch_lab` (consensus / 13F metrics — `revBeat`, `estimateRevisions`,
  `instOwnershipDir`, `thirteenF` — which the main scan has but Pitch Lab is not yet
  handed), `no_fundamentals_supplied`, `no_edgar_facts`, `not_reported`, `no_pe_ratio`,
  `insufficient_price_history`, `no_market_cap`.
- **`dataCoverage` in the report** (and `npm run pitch-lab -- coverage`) shows, per
  metric, how many pitches were ranked / thin / unranked / unrecorded and the missing
  reasons — the real peer coverage, once pitches come from live data.

### Database boundaries

The pure `lib/pitch-lab/` analysis and grading modules stay database-free. The
scheduled job uses two reviewed seams: `lib/pg/pitch-lab-store.js` for canonical
records, and `lib/pitch-lab-peer-bridge.js` for peer data and the report projection:

- **Read:** `getPeerMetrics()` — the peer table the nightly peer jobs maintain.
- **Write:** `requestPeerCoverage()` — the existing bounded, ticker-keyed request queue
  that the 5:30 PM `peer-coverage-refresh` job consumes. Filed **only** when
  `PITCH_LAB_PEER_REQUESTS=1` (default off), only when a metric came back
  `thin_peers`/`no_peers`, never during a peer-table outage, and never for a company
  with no industry or sector. It never writes peer metrics, proposals, ledgers or
  anything else, and never calls a model or an order path. The coverage then arrives
  on the next refresh, so a pitch ranked before that shows the gap honestly instead of
  waiting.

Nothing imports the bridge from `lib/pitch-lab/` and nothing schedules it. Callers pass
its `peers` result to `buildPitch` / `pitchFromModelResponse`.

## Daily loop

```
18:40 ET Mon–Fri  pitch-lab-daily   draw 15 → fetch → peer ranks → model calls → append pitches → grade → one digest
19:40 ET Fri*     mandate-review    analyse → weekly matrix → sized suggestions → store → publish → one weekly Telegram review
10:00 ET Sat      pitch-lab-report  analyse → publish report → one weekly Telegram learning report
```

\* The week's last trading day: Friday, or Thursday when Friday is a market holiday
(`isMandateReviewDay`). It runs one hour after that day's daily cycle so the day's grades are in.
Pitches made that evening enter on the next session, so they belong to the following week.

Start it disabled from the repository directory with `PITCH_LAB_ENABLED=0` in the
shared `.env`: `pm2 start pitch-lab-scheduler.js --name pitch-lab`. Do not pass
the gate as an inline PM2 environment variable; both `portfolio-manager` and
`pitch-lab` must read the same `.env` value so weekly phone ownership agrees.
One-off: `PITCH_LAB_ENABLED=1 node jobs/pitch-lab-daily.js daily --dry-run` (builds every prompt, calls no
model, records nothing); drop `--dry-run` to pitch, or use `grade` / `report`.

To enable after migration, restore verification, peer check, and dry run: set
`PITCH_LAB_ENABLED=1` in the shared `.env`, then restart **both** PM2 apps. Verify
the main scheduler suppresses its legacy Agent 1 weekly phone summary and the
Pitch Lab scheduler reports enabled. If the Pitch Lab app was ever started with
an inline gate, delete and recreate that PM2 app without the inline variable so
the shared `.env` remains authoritative.

- **Selection** (`selection.js`): names must pass Agent One's live catalog screen
  (`screenCatalogForAgent`) and have a quote price. **10 "screen"** picks are the top of Agent One's own
  attention ranking; **5 "random"** are a seeded draw from the rest of the same pool, so the analysis sees names
  the ranking would have skipped. A name pitched in the last 14 days is skipped. Peer-readiness is **not** a
  filter. There is no "mover" slot yet (the catalog has only a 52-week change). A short pool gives a short day,
  recorded as `shortfall`, never padded.
- **The draw is recorded in Postgres before any pitch and a date is drawn once.** A crashed or
  budget-stopped run resumes the same names; it can never re-roll after seeing a partial result.
- **Spend:** every call goes through the monthly Anthropic ceiling (role `pitch_lab`, which draws from the
  non-protected pool, so holdings monitoring is served first) and usage telemetry. Per-run caps:
  `PITCH_LAB_MAX_PITCHES` (15), `PITCH_LAB_MAX_USD` (1.00). The next request's
  worst-case cost must fit inside the remaining run cap before the provider is called. A budget stop ends the run;
  other failures drop only that name.
- **Failure is visible:** a dropped pitch, an empty/short selection, an unavailable catalog, a budget stop, a
  failed job, or a Postgres write failure is logged. Telegram gives one daily human digest plus action-required whole-job failures. A reply that is not exactly one valid JSON object,
  or fails pitch validation, is dropped, never repaired.
- **Timing:** pitches are made after the 16:00 close, so graded entry is the **next** session's close
  (`grading.js` rule); the stored reference price is the last close, context only.
- **Why a separate process:** `scheduler.js` carries the Phase 0 safety schedule. Keeping Pitch Lab out of it
  means it cannot change that surface (tested: `scheduler.js` must not mention Pitch Lab). Deploying the new
  PM2 app is a separate, reviewed step — `npm run deploy:restart` only restarts `portfolio-manager`.

### Daily digest (Telegram)

Plain text, no emoji. After the header and the "Agent 1 made N paper pitches…" line it walks
the **four pitches with the highest stored 0-100 mandate score** through all nine mandate
metrics, one line each, in the mandate's order:

```
1. NET — mandate score 44/100
Model conviction: 7/10
Revenue beat vs consensus: no data, not scored
Revenue growth (YoY): 67th percentile, 3.75/15 pts
…
Total: 27.75 of 63 available pts = 44/100 (5 of 9 metrics had data)
Stands out: Forward P/E (lower = cheaper), 92nd percentile, 8/8 pts.
Biggest risk: EPS trajectory (YoY), 67th percentile (just above the peer median), 4.5/18 pts.
```

- Every number comes from the `mandateScore` frozen on the pitch (`perMetric`); no model prose
  is quoted. The model's own 1-10 conviction is one secondary line.
- **Missing is never zero.** A metric without data says so and earns no points; the total shows
  points earned of points available (the /100 score is that ratio, as the scorer defines it) and
  how many of the nine metrics had data. A thin-peer cap is stated when it applied.
- A metric scored on fixed bands (too few peers to rank) or blended says so instead of showing a
  percentile it does not have.
- "Stands out" is the metric with the highest share of its own points; "Biggest risk" the lowest
  (ties go to the metric worth more points).
- A pitch with no 0-100 score (older record, unsupported inputs) is listed after the scored ones
  with the peer-only /10 line.
- A digest over Telegram's length limit is sent in whole parts (`splitTelegramMessage`), never cut.

### Frozen launch evaluation contract

`pitch-lab.grading.v1` was frozen before launch on 2026-10-14:

- Entry is the first market close after the pitch timestamp. Because the
  scheduled pitch run is after 16:00 ET, its entry is the next trading session's
  close.
- Outcomes are measured 5, 10, and 20 trading sessions after entry.
- SPY is the benchmark over the identical entry and exit sessions.
- Stock returns include 10 basis points of cost on entry and 10 basis points on
  exit; excess return is that net stock return minus SPY's return.

Changing any of these rules requires a new `GRADING_VERSION`; existing outcomes
remain immutable and are never silently reinterpreted.

### Not covered (still open)

- **No "mover" selection slot, no catalyst / macro-regime / fixed-reason-list features, no exit-rule
  counterfactual, and no website endpoint (D-3).**
- **Grading is still against SPY only.** A pitch that beat SPY because its whole sector
  rallied still counts as a win. Sector-relative grading needs sector return data and is
  a separate step.
- **Consensus and 13F metrics are still null in Pitch Lab** (`not_supplied_to_pitch_lab`).
  Handing them in from the snapshot store / `lib/thirteen-f.js` is a separate step.
- **Real coverage is unknown from here.** It depends on `PEER_METRICS_ENABLED` /
  `PEER_METRICS_EDGAR` being on at the Jetson and on the cohorts having filled. Run the
  dry run there and read `coverage`.

## Statistical method (and why)

- **Correlation factor = Spearman rank correlation** between the rating (or metric)
  and excess return, −1 to +1. Conviction is ordinal and returns are fat-tailed, so
  ranks are more honest than Pearson. **Negative is a valid finding** (higher
  conviction did worse).
- **Effect size in returns:** excess return per conviction point, and per one
  standard deviation of each metric (so metrics are comparable), from a regression
  with **cluster-robust standard errors**.
- **Clustering:** pitches made in the same ISO week share a market and overlapping
  holding periods, so they are not independent. Standard errors, p-values (df =
  weeks − 1) and the bootstrap interval all treat a week as the unit. Configurable
  to `day`.
- **Many metrics at once:** metric verdicts use Benjamini–Hochberg q-values
  (false-discovery rate 10%), so ~16 metrics don't produce a lucky "winner".
- **Minimums:** under 30 graded pitches or 8 independent weeks, the verdict is
  `insufficient_data` — numbers are shown but no conclusion is drawn.
- **Missing data:** each metric also reports the result gap between pitches where
  it was present vs missing — missingness itself can carry information.
- Verdicts: `positive` / `negative` require both the regression test and the
  bootstrap interval to exclude zero; otherwise `inconclusive`.

Rough scale: an effect as small as 0.5% per conviction point needs a few hundred
graded pitches spread over months to show up. The per-month view will say
"insufficient data" for a long time; that is correct, not a bug.

## Data coverage (why a metric says "no data")

The daily digest ends with `Data behind today's scores`: how many of the day's scored pitches
had each mandate metric. Read it after any data change. What feeds each metric:

| Metric | Source | Why it is missing when it is |
|---|---|---|
| Revenue growth, EPS trajectory, margin trend, forward P/E, balance sheet | Yahoo fundamentals + EDGAR facts, ranked against the peer table | No EDGAR facts / not reported / fewer than the minimum peers (then fixed bands, where revenue growth also needs acceleration). Gross margin uses the filed `GrossProfit` line, else revenue minus cost of revenue (never mixed within one comparison); companies with neither (airlines, banks) have no margin value. Since 2026-11-21: missing quarters are derived from the company's own year-to-date and full-year figures (fourth quarters, cash-flow lines), the revenue line with the most recent data wins over a stale tag, and foreign IFRS filers still have no SEC data here. `node scripts/pitch-lab-missing-data.js` explains each "no data" on recent pitches. Turn on `PITCH_LAB_PEER_REQUESTS=1` so thin cohorts are requested from the 17:30 peer refresh. |
| Revenue beat | Consensus history (`consensus_snapshots`) + reported revenue | Needs a snapshot taken BEFORE the quarter was reported. No peer values exist, so it is always scored on fixed bands. |
| Estimate revisions | Consensus history | Activates only with >= 3 snapshots spanning >= 30 days for that ticker; the digest says "building history (n of 3 snapshots, d of 30 days)" until then. Known definition gaps (window, quarter rollover, next-12-month EPS) are in `docs/roadmaps/consensus-metrics-plan.md`. |
| Institutional ownership, 13F | SEC 13F data sets (`lib/thirteen-f*.js`, `lib/cusip-map.js`) | **Not ingested yet**: the maths exists, no job downloads the data sets or maps tickers to CUSIPs. Next data batch. |

**Consensus collector.** History used to accumulate only for names the universe and peer jobs
touched, so most pitched names had none. `node jobs/pitch-lab-daily.js consensus-collect`
(scheduled 07:10 ET Mon-Fri in the `pitch-lab` process, only with `PITCH_LAB_CONSENSUS_COLLECT=1`)
observes Yahoo consensus for Agent One's screened pool: the top 60 of its ranking every day, then
the rest least-recently-observed first, `PITCH_LAB_CONSENSUS_LIMIT` (250) a pass, skipping
anything observed in the last 20 hours. It appends to the same durable `consensus_snapshots`
history, through the same row builder, that the universe and peer jobs write — so the live mandate
scorer reads it too. Estimate revisions therefore start appearing about 30 days after it is
switched on, and not before.

## Weekly matrix

`report.weeklyMatrix` (`pitch-lab.weekly-matrix.v1`), built by `weekly-matrix.js`. For each
holding period: one row per mandate metric (always all nine), one column per **ISO week of
entry** (the same week rule the analysis clusters on), then the aggregate.

- **Cell** = Spearman correlation between the metric's score and the pitch's excess return vs the
  benchmark. Each metric has one `basis` per holding period, never mixed: `peer_percentile` (rank
  among industry peers) wherever peers cover at least half of the pitches the scorer could score,
  otherwise `points_share` (the share of the metric's own mandate points from the stored 0-100
  score). The second exists because revenue beat, estimate revisions and the 13F pair are scored on
  fixed bands and have no peer rank; without it they could never be reviewed. Both are
  direction-adjusted, so **positive always means the metric worked the way the mandate expects**.
- `overlaps`: pairs of metrics whose scores rank the same pitches almost identically
  (|Spearman| >= 0.7 on >= 50 shared pitches). Weighting both mostly counts one signal twice.
- **Aggregate** = the report's own all-time `peerMetrics` block (cluster bootstrap, BH q-value
  across the nine). It is the only evidence that can create a suggestion.
- **Weekly cells are descriptive.** A cell needs 10 usable pitches, else it is blank with its
  count; `significant` only when its own interval excludes zero. Immature pitches are left out.
- `weeksPositive` / `weeksNegative` / `weeksUsed`: the weekly tally.
- `consistency.score`: mean weekly correlation ÷ its week-to-week standard deviation (needs 3
  weeks). Higher = more reliable.
- `spread`: mean excess return of the top fifth of pitches by the metric minus the bottom fifth
  (`overall`, per week on each cell, and `meanWeekly` / `sdWeekly`). The spread should be large and
  positive; its `sdWeekly` should be small.
- `relative`: is the metric clearly weaker (`below_others`) or stronger (`above_others`) than the
  other metrics? Whole weeks are resampled and the 95% interval of (its correlation − the median of
  the others') must exclude zero. Withheld below the report's sample minimums.
- Each week also carries `graded`, `meanExcessReturn` and `meanBenchmarkReturn` (the benchmark over
  those pitches' own holding periods, not the calendar week).

```
weeklyMatrix: { version, options,
  horizons: [ { horizonDays, graded, weekCount,
    weeks: [ { week, weekStart, graded, meanExcessReturn, meanBenchmarkReturn } ],
    overlaps: [ { a, b, rho, n } ],
    metrics: [ { id, label, basis,
      cells: [ { week, n, rho, ci95, significant, spread } ],
      aggregate: { n, weeks, rho, ci95, excessReturnPerSd, verdict },
      weeksPositive, weeksNegative, weeksUsed,
      consistency: { meanWeeklyRho, sdWeeklyRho, score },
      spread: { overall, meanWeekly, sdWeekly, weeksUsed },
      relative: { status, reason, difference, ci95, comparedWith } } ] } ] }
```

## Mandate Review adjustments

**Since 2026-11-23:** the review is never gated. Below 30 graded pitches / 8 weeks it is labelled
early evidence (`sample.stage`), and a **weekly tilt** moves 0.5 pts inside each category without a
significant finding, from the worse- to the better-correlated metric (`forcedTilt` in
`mandate-adjustments.js`). Each review carries `summary` (plain-words top line, `review-summary.js`)
and `conclusion` (paste-ready text). The job sends the message, a weight chart PNG
(`weight-chart.js`), the `.xlsx` and the conclusion, each once. One-off extra review dates:
`EXTRA_MANDATE_REVIEW_DATES` in `schedule.js`. The rules below describe significant moves.

The weekly review (`pitch-lab.mandate-review.v1`, additive fields) now carries:

- `adjustments` — `mandate-adjustments.js` output, or `null` (insufficient data, or a report with no
  matrix). One row per mandate metric, in mandate order:
  `{ metricId, label, category, currentBps, changeBps, suggestedBps, direction, confidenceLabel, basis, evidence, reviewDirection?, wantedBps?, sized? }`
  plus `horizonDays`, `rules`, `currentTotalBps`, `netChangeBps` (always 0) and `summary`.
- `weeklyMatrix` — the matrix above, trimmed to the most recent 26 week columns (aggregates still
  cover every week). The full matrix is on the report and in the export.

Rules. **Suggestions only: nothing reads or writes the mandate config.**

- 100 bps = 1 mandate point. Suggestions are read from the **10-day** results.
- **The aggregate decides.** `more`: positive verdict with q ≤ 0.10. `less`: negative verdict with
  q ≤ 0.10 (also `reviewDirection: true`: the metric is working backwards), **or** the metric is
  `below_others` — clearly weaker than the other metrics even when none is strong — which is
  capped at `watch`.
- **Weeks set the confidence, never the direction.** `recommended` when at least 3 weeks have a
  correlation and 60% of them agree with the aggregate; otherwise `watch`. One bad week does not
  downgrade a metric. A change is actionable from the first review that shows it.
- **Size:** 100 bps when recommended, 50 bps when watch; never more than 100 bps a review, always a
  multiple of 50, never below zero.
- **The mandate stays at 100 points and each category keeps its total.** A move is paired inside
  its category: first against opposite suggestions, then against metrics with enough data and no
  clear effect (`direction: "offset"`). Metrics with no data or too little data are never the other
  side. A move with nothing to pair against is reported with `sized: "not_sized"` and 0 bps.
- **Relative to the live weights**, not stacked on an earlier review: an unapplied suggestion simply
  shows again.
- The original `metrics[]` verdicts (raw metric values, across horizons) are unchanged. The
  adjustments use the peer percentile because that is what the mandate scores on.

- `mandateWeights` — the exact weights the review was sized against (`fingerprint`, `points`). The
  job reads `config/scoring/mandate-v2.js` **fresh from disk on every run** (`currentAgentScoring`),
  so a weight change is picked up even if the `pitch-lab` process was not restarted; when the
  running process is behind the file it also sends a Telegram warning to restart (new pitches are
  scored by the running process).
- `metricCandidates` — `{ horizonDays, add[], remove[] }`, soft ideas about the metric list
  (`metric-candidates.js`). `add`: a recorded feature the mandate does not weight whose effect
  survives the false-discovery control (`consider`) or whose interval excludes zero (`leaning`).
  `remove`: a mandate metric with `no_data`, a `flat` effect on >= 100 pitches, a `backwards`
  effect, or one that `overlaps` another. Not sized; printed in Telegram only when non-empty.

The export also writes a **Change request** tab and `…-change-request.txt`: the sized changes as
paste-ready text for whoever applies them through Claude and a reviewed commit. Nothing applies a
change automatically, and there is no button.

The Telegram review ends with one line per metric (`Revenue growth (YoY): +100 bps, recommended
(went with better results; corr +0.19, positive 8 of 10 weeks)`).

**Spreadsheet:** `node jobs/pitch-lab-daily.js review-export` (Jetson, from Postgres) or
`npm run pitch-lab -- review-export [--demo]` (local) writes
`data/pitch-lab/review-export/mandate-review-<period>.xlsx` and a `.csv` per tab: Summary,
Adjustments, Matrix and Spread for each holding period, and Pitches (the per-pitch percentiles and
returns everything else is computed from). It stores no review and sends nothing.

Not built: range/threshold suggestions (needs returns by scoring band first), overlap between
metrics (partial correlation), out-of-sample scoring of frozen suggestions, and a sector-neutral
check column.

## Tracked metrics (category E) and the shape check

**Since 2026-12-03** (`docs/releases/2026-12-03-tracked-metrics-shape.md`).

- `TRACKED_METRICS` (`config/scoring/mandate-v2.js`) are real mandate weights held at 0 points in
  category E: momentum1m, momentum3m, atrBelow20dHigh, priceVs200dma, rsi14, relativeVolume,
  operatingMargin, fcfYield, daysToEarnings. `reviewScoring(agentId)` merges them for the review;
  the live scorer reads `AGENT_SCORING` only. The matrix carries them with `group: "tracked"`
  (basis `peer_percentile` for operating margin / FCF yield when 8+ peers, else `raw`).
- Adjustments: `promoteTracked` moves 0.5 pt (1 pt when significant) from the weakest weighted
  metric to the best tracked one each week (`tracked_tilt` / `funds_tracked_metric`,
  `crossCategory: true`). A tracked metric that works against returns stays at 0 (`already_zero`).
  Promoting one to real points needs live-scorer support in `lib/mandate-score.js` first.
- Shape check (`shape-check.js`): `matrix.horizons[].metrics[].shape` (`rising | falling |
  sweet_spot | flat`, buckets, top-minus-bottom) and `.bands` (peer-percentile metrics), decided
  on a week-by-week t interval at 99%. `review.shape` (`summarizeShapes` in `mandate-review.js`)
  keeps a falling / sweet-spot finding only when another holding period agrees (or none is checked
  yet, then marked "seen at N days only"). Suggestions are text; changing a direction or a band is
  a mandate change for a person to approve.

## Report contract (what the website reads)

`report.json`, `schemaVersion: "pitch-lab.report.v3"` (v2 added `peerMetrics` per horizon and `dataCoverage`; v3 analyses conviction one scale at a time — `conviction` is the 1–10 cohort, `convictionLegacy` the old 1–5 pitches, never mixed — and adds `mandateScore` and per-horizon `clusters`; pitch records are `pitch-lab.pitch.v3`):

```
{ schemaVersion, gradingVersion, generatedAt, dataSources[], isSyntheticDemo,
  totals: { pitches, gradedByHorizon: { "5": n, ... } },
  assumptions: { benchmark[], costPerSide[], success },
  options, convictionScale, convictionRubric, legacyConvictionRubric /* null when no 1–5 pitches */,
  periods: [ { id, label, from, to, pitchCount,
    horizons: [ { horizonDays, graded, clusters, meanExcessReturn, hitRate,
      conviction: { scale, n, clusters, spearman: { rho, ci95 }, excessReturnPerPoint: { estimate, se, ci95, pValue, df },
                    buckets: [ { conviction, meaning, n, meanExcessReturn, medianExcessReturn, hitRate, hitRateCi95 } ],
                    verdict: { label, summary } },
      metrics: [ { id, label, group, coverage: { present, missing }, clusters, spearman: { rho, ci95 },
                   excessReturnPerSd: { estimate, se, ci95, pValue, qValue },
                   missingVsPresent: { meanExcessPresent, meanExcessMissing, difference },
                   verdict: { label, summary } } ],   // sorted by |rho|
      convictionLegacy: { ...same shape as conviction, scale 5 } | null,
      peerMetrics: [ ...same shape, one per mandate metric, tested on its industry-peer percentile; group: "peer_rank" ],
      mandateScore: { ...one metric block, id "mandateScore", its own family so it never shifts metric q-values }
    } ] } ],
  dataCoverage: { pitches, pitchesWithPeerData, peerSetLevel, peerSetMode, peerSetReason,
    peerRankStatus: { [metricId]: { ranked, thin_peers, no_peers, missing_value, peer_data_unavailable, not_recorded, rankedShare } },
    missingReasons: { [featureId]: { present, missing: { [reason]: n } } } },
  weeklyMatrix: { ...see "Weekly matrix" } }
```

Returns are decimals (0.012 = 1.2%). A website must show the `isSyntheticDemo`
banner when true. Adding fields is fine; renaming/removing one is a new
`schemaVersion`.

## Getting it onto the website (when ready)

The site (`samuelhuffard/proto-dashboard`, Vercel) already reads the shared
Upstash Redis. Simplest path, no new server surface:

1. On the Jetson, a scheduled job runs `grade` then `analyze` daily after the close.
2. It publishes `report.json` to one Redis key (e.g. `proto:pitch-lab:report`)
   through the prototype's `proto:*`-only store.
3. The site adds a page that reads that key and renders it (the layout in
   `render-html.js` can be ported directly).

Alternative: a read-only `GET /pitch-lab/report` on `server.js`. Either way the
site only ever reads.

## Next steps (not done yet)

1. Apply migration `0010`, deploy the separate scheduler disabled, then run the
   peer check and daily `--dry-run` on the Jetson.
2. Add the read-only website page backed by the published `pitchlab:report` key.
3. Hand consensus and 13F observations into the Pitch Lab feature snapshot.
4. **Conviction beyond the metrics:** a multivariate model to test whether
   conviction adds information the metrics don't already carry.
