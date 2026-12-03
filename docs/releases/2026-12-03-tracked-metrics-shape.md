# Deploy: nine tracked metrics at 0 pts and the shape check (2026-12-03)

**For:** Sam H. **Approved by:** Sam C. **Target:** before **Fri 2026-12-04 19:40 ET** (the weekly
Mandate Review). Backend branch `claude/new-metrics-shape` (on top of `mandate-v3` f4abe68);
dashboard branch `claude/new-metrics-shape` (on top of `main` 4d7d758).

## What ships (Pitch Lab, paper only, suggestions only)

- **Nine new metrics as real mandate weights at 0 points (category E,
  `TRACKED_METRICS` in `config/scoring/mandate-v2.js`):** 1-month momentum, 3-month momentum,
  distance below the 20-day high (ATRs, lower is better), price vs 200-day average, RSI, volume vs
  30-day average, operating margin, free-cash-flow yield, days to next earnings (lower is better).
  Operating margin and FCF yield are read as an industry percentile (8+ peers, else raw); the rest
  raw. `reviewScoring("agent-1")` merges them for the review only; the live scorer
  (`AGENT_SCORING`) is unchanged, so **live scores do not change and this is not a research
  release**.
- **The review sizes all 18.** A tracked metric can earn weight every week: the best tracked
  metric takes 0.5 pt (1 pt when significant) from the weakest weighted metric
  (`basis: "tracked_tilt"` / `"funds_tracked_metric"`, cross-category, total stays 100). The
  Telegram table has 18 lines, the chart 18 bars. Giving a category E metric real points still
  needs a reviewed commit plus live-scorer support (the conclusion says so).
- **Shape check** (`lib/pitch-lab/shape-check.js`, review only): per metric, five equal groups by
  value and the mean return vs SPY of each. A finding needs a 99% interval across entry weeks
  (week-by-week t interval) AND agreement at another holding period:
  `falling` = looks backwards (consider flipping direction), `sweet_spot` = a middle range beats
  both ends (consider scoring a range highest). Peer-percentile metrics also get mean return per
  mandate scoring band, flagged only when the top-25% band clearly beats the top-10% band.
  On pure noise it flags about 1 metric in 200. Shown in Telegram (one line when clean), the
  conclusion, a new **Shape check** export tab and the website. Text only; never applied.
- New recorded features: `operatingMargin`, `fcfYield`, `daysToEarnings` (SEC TTM first, Yahoo
  fallback) and their peer percentiles. Not in the model's prompt.
- Peer rows (`pm:peer-metrics`) gain `operatingMargin` and `fcfYield`; they fill over the nightly
  peer refreshes, so the two peer percentiles show "no data" until then.

Compute: the shape check adds a few passes over the pitches per metric (well under a second);
the weekly analysis stays around 9 s on 400 demo pitches.

Not changed: dependencies, env vars, `scheduler.js`, `server.js`, database schema, the live
mandate weights.

## Jetson steps

Use Sam C's prompt: fast-forward `mandate-v3`, `npm run deploy:restart`, then
`pm2 restart pitch-lab` (the review and daily features live in that process).

## Dashboard

Review page: 18-row weight table and chart (tracked rows marked), matrix grouped into mandate
and tracked metrics, and a Shape check panel. Older reviews without these fields still render.
`npm test && npm run predeploy && npx vercel --prod --scope samuelhuffard-9533s-projects`.

## Rollback

```bash
git switch --detach <the HEAD you wrote down>
npm run deploy:restart
pm2 restart pitch-lab
```
