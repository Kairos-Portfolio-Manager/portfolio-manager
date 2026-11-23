# Deploy: Mandate Review every week, with chart, plain-words top line and conclusion (2026-11-23)

**For:** Sam H. **Approved by:** Sam C. **Deadline:** before **Tue 2026-11-24 19:40 ET** (the
one-off extra review).
**Includes everything not yet on the Jetson:** data coverage (11-18), margin/wording/shadow
(11-19), 13F dry run (11-19), SEC quarterly figures (11-21). This branch
(`claude/review-weekly-forced`) is built on all of them: one merge ships everything.

## What ships in this part (Pitch Lab, paper only, suggestions only)

- **No more "not enough data" review.** The review sizes suggestions every week from week 1.
  Below 30 graded pitches / 8 independent weeks it is labelled **early evidence** instead of
  stopping (`review.sample`).
- **Weekly tilt.** In a category with no statistically significant move, the metric with the
  better aggregate correlation takes 0.5 pts from the one with the worse correlation, every
  week (needs 10 scored pitches each; a tie moves nothing). Labelled "weekly tilt". Category and
  100-point totals unchanged. Significant findings move as before (0.5 / 1 pt).
- **Top line in plain words** at the top of the Telegram review (`review.summary`), e.g.
  "Revenue beat looks overweighted next to Revenue growth: worse at 10 days (-0.18), flat at
  20 days (+0.02). -0.5 pts, weekly tilt."
- **Weekly correlation matrix in the message** (last 4 weeks + all weeks, 10-day results).
- **Weight chart** (PNG) sent with the review: blue = kept, green = added, red = removed, % of
  the mandate on the y axis, one bar per metric.
- **Spreadsheet** (`.xlsx`) sent with the review every week.
- **Paste-ready conclusion** sent as its own message (`review.conclusion`): the plain-words
  summary and the exact weight changes, to paste into Claude for a reviewed code change. The
  mandate is never changed automatically.
- **Extra review Tue 2026-11-24 19:40 ET** (`EXTRA_MANDATE_REVIEW_DATES`), on everything graded
  so far; the weekly Friday 19:40 ET review continues (next: Fri 2026-11-27).

Not changed: dependencies, env vars, `scheduler.js`, `server.js`, database schema (the review row
is JSONB; new fields are additive), the mandate config.

## Jetson steps

Use Sam C's prompt. `pm2 restart pitch-lab` is required (the review schedule and code live in
that process). Check: `node -e 'import("./lib/pitch-lab/schedule.js").then(m => console.log(m.nextMandateReviewAt()))'`
→ `2026-11-25T00:40:00.000Z` (Tue 19:40 ET).

## Dashboard

The website's review page gains the top line, chart, matrix, weight table and a copy button for
the conclusion: `portfolio-dashboard` branch `claude/review-weekly-ui`, deployed separately
(`npm run predeploy && npx vercel --prod --scope samuelhuffard-9533s-projects`). It reads the
fields above; older reviews without them still render.

## Rollback

```bash
git switch --detach <the HEAD you wrote down>
npm run deploy:restart
pm2 restart pitch-lab
```
