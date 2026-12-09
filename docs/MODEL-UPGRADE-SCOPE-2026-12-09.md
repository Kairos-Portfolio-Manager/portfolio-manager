# Backend Claude model upgrade: scope (2026-12-09)

Status: **scope only. No backend code has been changed.** Written against the deployed commit `50d6219` (`mandate-v3`).
Governance: **Tier 2** (model budget, agent prompt/policy, production behavior release). Needs independent agent review plus Scris's explicit approval before any release. Pitch Lab methodology is Scris's lane.

## 1. Summary

- Four backend call sites use Claude, all on 4.x models. The target models are `claude-opus-5-5` and `claude-sonnet-5-5`.
- A model-name swap alone **breaks things**. There are three hard blockers and one fail-closed gate:
  1. `ai-overlay.js` forces a tool call (`tool_choice: {type:"tool"}`). Opus 5.5 and Sonnet 5.5 reject that with a 400.
  2. Thinking is on by default on both new models and its tokens count against `max_tokens`. Current limits (500, 700, 1200, 1400) were sized for no thinking. A cut-off reply is discarded by design in four places, so this fails closed and would quietly lose output.
  3. `lib/anthropic-pricing.js` has no entry for either model. By design, an unpriced model is refused before the API call, so every call would fail.
  4. `lib/ai-budget.js` picks the Sonnet reserve by matching the literal string `"claude-sonnet-4-6"`.
- Highest-value order: pricing and budget plumbing first (dormant), then generator and evaluator, then weekly review, and **Pitch Lab last and separately** because it changes pitches and therefore the cohort.

## 2. Inventory: what calls Claude, and how live it is

December month-to-date spend (from `npm run anthropic:spend` on the Jetson, 138 priced records, cap configured at $50): **$4.91 total**.

| # | Call | File | Model now | Where set | Dec MTD | Live? |
|---|---|---|---|---|---|---|
| 1 | Research proposal generator (`generator`, `generator_policy_revision`, retries) | `lib/ai-overlay.js:8` | Opus 4.8 | env `RESEARCH_PROPOSAL_MODEL`, not set, so default | **$3.74** (generator $3.50, policy revision $0.23) | Scheduled 17:15 Sun-Thu (`scheduler.js:223`) |
| 2 | Evaluator (APPROVE/REVISE/REJECT) | `lib/evaluator.js:22,120` | Opus 4.8; Sonnet 4.6 on the budget fallback tier | env `EVALUATOR_MODEL`, not set | **$0.00 this month** | Wired in, but no call this month (consistent with zero real proposals) |
| 3 | Pitch Lab daily pitches | `jobs/pitch-lab-daily.js:57,202` | Sonnet 4.6 | env `PITCH_LAB_MODEL`, not set | $1.18 | Daily |
| 4 | Weekly review lessons | `jobs/weekly-review.js:25` | Sonnet 4.6 | **hard-coded**, no env | $0.002 | Weekly |

The Jetson `.env` has none of the model overrides set. `ANTHROPIC_PRICING_VERSION` is not pinned. `RESEARCH_RUN_MAX_USD` and `ANTHROPIC_MONTHLY_MAX_USD` are set.

Dashboard (separate repo, already done on branch `claude/dashboard-model-upgrade-2026-12-09`): agent chat (Sonnet 4.6 to 5.5) and Labs analysis (Opus 4.8 to 5.5). The dashboard `mac-companion` runs the Claude Code CLI on the Mac and is not an API call.

## 3. What breaks and why (with exact locations)

### 3.1 Forced tool use (blocker): `lib/ai-overlay.js:468-469`
`tool_choice: { type: "tool", name: "submit_research_decision" }` returns a 400 on Opus 5.5 and Sonnet 5.5.
- The tool already has `strict: true` and `additionalProperties: false` (lines 20-23), which is the documented replacement half.
- Change: `tool_choice: {type:"auto"}`, add one explicit sentence to the user/system prompt ("Submit your decision with the `submit_research_decision` tool"), and rely on the existing parser.
- New risk: `auto` does not guarantee a tool call. `responsePayload()` (line 90-94) already falls back to text and the existing format-recovery loop (lines ~520-530, max 2 retries) catches invalid output. Failure mode is extra paid retries, not a wrong decision. **Measure the tool-call rate before release.**
- `tests/ai-overlay.test.js:268` asserts `tool_choice.name`; it must change.

### 3.2 Thinking eats `max_tokens` (blocker)
Both models think by default (adaptive). Opus 5.5 cannot disable thinking at all; Sonnet 5.5 rejects `{type:"disabled"}`. Effort is the control. Thinking tokens count toward `max_tokens` even when not returned.

| Call | `max_tokens` now | Where | Why it matters |
|---|---|---|---|
| Generator | 1400 default, hard cap 2000 (`MAX_PROPOSAL_MAX_TOKENS`) | `ai-overlay.js:9-10,80-88` | The 2000 cap is in code, so the env var cannot raise it. Needs a code change. |
| Evaluator | 700 | `evaluator.js:156` | Truncation returns REJECT (fail closed, line 181-184). Would silently reject proposals. |
| Pitch Lab | 1200 | `pitch-lab-daily.js:58,151` | Truncation throws `reply_truncated` and the pitch is dropped (line 183-189). Up to 15 pitches/day lost. |
| Weekly review | 500 | `weekly-review.js:49` | Truncation discards lessons (line 75-78). |

Plan: set an explicit `output_config.effort` per call (Opus 5.5 defaults to `medium`, Sonnet 5.5 to `high`) and raise `max_tokens` with room for thinking plus reply. Starting points to test, not decisions: generator `medium`, evaluator `medium`, Pitch Lab `medium`, weekly review `low`. Quality-first judgment calls (generator, evaluator) should be tested at `high` too.

### 3.3 Pricing table (blocker): `lib/anthropic-pricing.js`
- Unknown models throw `UnknownAnthropicModelError` before the API call (lines 108-116). Models listed today: Fable 5, Opus 4.8/4.7/4.6/4.5, Sonnet 5/4.6/4.5, Haiku 4.5. **Missing: Opus 5.5, Opus 5, Sonnet 5.5, Haiku 5.5, Fable 5.1/5.2.**
- `rates()` (lines 26-34) hard-codes cache write 1.25x / 2x and **cache read 0.1x**. Opus 5.5 and Sonnet 5.5 cache reads are **0.05x**, and Fable 5.1/5.2 are 0.025x. Using the helper as-is overstates cache-read cost (conservative, but wrong). It needs an explicit `cacheRead` argument.
- **Haiku 5.5 is tiered:** prompts over 100K tokens (counting cache reads and writes) cost 5x. The table and the pre-call upper bound (lines 151-174) have no tier concept. Only matters if Haiku 5.5 is ever adopted.
- **Existing error:** the `2026-09-01` pricing version prices Sonnet 5 at $3/$15. Anthropic's pricing page now says that increase "will not occur" and $2/$10 is the standard price. The version is immutable by design, so the fix is a **new** version, not an edit. It currently overstates (conservative) and only affects Sonnet 5, which PM does not use.
- Rates to enter (USD per million tokens, from Anthropic's pricing page as fetched 2026-12-09; the page showed no last-updated date):

| Model | Input | 5m write | 1h write | Cache read | Output |
|---|---|---|---|---|---|
| claude-opus-5-5 | 4 | 5 | 8 | 0.20 | 20 |
| claude-opus-5 | 5 | 6.25 | 10 | 0.50 | 25 |
| claude-sonnet-5-5 | 2 | 2.50 | 4 | 0.10 | 10 |
| claude-sonnet-5 (corrected) | 2 | 2.50 | 4 | 0.20 | 10 |
| claude-haiku-5-5, prompt up to 100K | 0.10 | 0.125 | 0.20 | 0.01 | 0.50 |
| claude-haiku-5-5, prompt over 100K | 0.50 | 0.625 | 1 | 0.05 | 2.50 |
| claude-fable-5-2 | 8 | 10 | 16 | 0.20 | 40 |

- The pricing version rolls by date (`pricingVersionForDate`, line 95-99) and authorization time binds each call to its version. A new version must slot in without disturbing stored records, because every stored usage row is repriced from its immutable version and must match exactly (`docs/ANTHROPIC-COST-GOVERNANCE.md`).
- Unverified: whether thinking tokens are billed at the output rate. The fetched pages did not state it. Verify on a live smoke call by comparing `usage.output_tokens` to the visible reply length.

### 3.4 Budget guard string coupling: `lib/ai-budget.js`
- Line 130-132 chooses the evaluator reserve with `model === "claude-sonnet-4-6"`. With any other Sonnet name it silently uses the Opus reserve ($0.10 instead of $0.02).
- `evaluator.js:120` hard-codes the same fallback name. The tier is already known (`reserveEvaluator()` returns `"opus"` or `"sonnet"`, lines 89-100), so pass the tier through instead of re-deriving it from a model string.
- The fallback is opt-in (`RESEARCH_ALLOW_EVALUATOR_FALLBACK`, not set), so this is latent, not live.

### 3.5 Refusals and fallbacks (decision needed)
- The new models can return `stop_reason: "refusal"`. None of the four callers branch on it. All four fail closed (empty text becomes REJECT, zero lessons, or an invalid parse that triggers retries), so behavior is safe but the generator would waste up to 2 paid retries per refusal.
- Anthropic's guidance is to opt into server-side fallbacks. **I recommend not doing this at first.** The budget guard asserts one model per authorization (`anthropic-pricing.js:153`) and prices by that model. A fallback run bills at a different model's rate and would break that accounting, and the fallback target would also need a price entry. Decision for Sam and Scris; default is fail closed plus log `stop_details`.

### 3.6 SDK version
- Backend: `@anthropic-ai/sdk ^0.39.0` (installed 0.39.0). Current release is 1.19.0. Dashboard is on 0.104.1.
- Raw request fields pass through at runtime, so new parameters likely work on 0.39.0, but I have not confirmed this against a live call, and every existing test stubs the client.
- A move to 1.x also moves the API version to `2026-10-21`. Requests with `temperature`/`top_p`/`top_k` return 400 there; **PM sends none of these** (checked all four request builders). Other 1.x changes (Text Completions removed, tool-runner compaction removed, Bearer auth header) do not apply to PM's plain `messages.create` calls, but I have not read the TypeScript changelog end to end.
- Recommendation: separate PR from the model change, verified with a live smoke call.

## 4. Things that are fine
- No `temperature`, `top_p`, `top_k`, prefill, thinking-budget, or computer-use settings anywhere in the backend.
- Responses are read by block type (`find(b => b.type === "text")`, tool block found by name), so a leading thinking block is harmless.
- `maxRetries: 0` and one authorization per call are preserved.
- Each pitch already records `provenance.model` and `promptVersion` (`lib/pitch-lab/pitch.js:272-273`), so a model change is visible in the data.

## 5. Pitch Lab and the cohort (governance)
- R1 was deployed 2026-12-09 and defined a new cohort (exact time is in the deploy report). Changing the Pitch Lab model changes conviction and pitch text, so it starts another cohort.
- Review/grading code does not segment by `provenance.model` today. A cohort split has to be an explicit decision, not an automatic one.
- Recommendation: do **not** bundle the Pitch Lab model change with the generator/evaluator release. Before switching, run Sonnet 5.5 in shadow on the same tickers (dry run, no stored pitches) and compare outputs and truncation rate. Get Scris's approval and record the new cohort start time.
- The generator and evaluator changes do not touch Pitch Lab scoring.

## 6. Proposed change set

**Release A (no behavior change, dormant):**
1. Add the new models to `anthropic-pricing.js` under a **new** pricing version. Add an explicit `cacheRead` rate parameter. Add the Haiku 5.5 prompt-size tier or explicitly refuse Haiku 5.5. Correct Sonnet 5 in the new version. Update the cost-governance doc's model list.
2. Replace the `"claude-sonnet-4-6"` string compare in `ai-budget.js` with the tier the evaluator already receives.
3. Move all model IDs into one module (`config/anthropic-models.js`). Make the weekly-review model env-configurable like the other three.
4. Tests: `tests/anthropic-pricing.test.js`, `anthropic-monthly-budget.test.js` (27 references), `anthropic-usage.test.js` (9), `ai-budget.test.js` (3), `anthropic-weekly-budget.test.js` (1), `pitch-lab-daily.test.js` (6).

**Release B: generator and evaluator to Opus 5.5:**
5. `ai-overlay.js`: `tool_choice: auto`, prompt instruction, raise default and cap `max_tokens`, set effort. Update `tests/ai-overlay.test.js:268`.
6. `evaluator.js`: raise `max_tokens` from 700, set effort, model to Opus 5.5.
7. Request shapes must stay valid on the old models too (effort and `auto` tool choice work on Opus 4.8 and Sonnet 4.6), so **rollback is an env var** (`RESEARCH_PROPOSAL_MODEL`, `EVALUATOR_MODEL`) plus `npm run deploy:restart`, with no code revert.

**Release C: weekly review to Sonnet 5.5** (trivial spend, a good canary for the usage and pricing path).

**Release D: Pitch Lab to Sonnet 5.5**, own release, own approval, own cohort stamp.

**Optional, separate PR:** SDK 0.39.0 to 1.x.

## 7. Verification plan
- Unit tests for each change above, run in the backend worktree (`npm test`; baseline count at `50d6219` not re-run for this scope).
- A throwaway **live smoke script** that sends each call site's real request builder to the new model with fixture inputs, through the budget guard. This should cost cents. It confirms: no 400, tool-call rate on `auto` (generator), thinking token usage vs `max_tokens`, `usage` shape, and the cost recorded matches the new price table.
- Run the generator against recorded real inputs on Opus 4.8 and 5.5 side by side. Compare valid-output rate, retry rate, citation validity and cost.
- After deploy: `npm run anthropic:spend` by model and role, fresh logs, health check, and a check that no `reply_truncated` or `max_tokens` warnings appear.

## 8. Open questions and what I did not verify
- Whether research-scan is currently producing model calls after the Phase 0 pause: December spend shows generator calls, so it appears so, but I did not read runtime logs.
- Thinking-token billing (see 3.3) and whether `usage.output_tokens` includes thinking.
- Real output-token usage per call. The spend report gives dollars only, so the right `max_tokens` values need a measured run, not a guess.
- The TypeScript SDK 0.39 to 1.x changelog, read in full.
- Haiku 5.5 was not scoped for adoption beyond its price entry.
- Effort levels above are starting points and need an evaluation on real inputs.
- Decisions needed: refusal fallbacks (3.5), Pitch Lab timing and cohort handling (5), whether to adopt the SDK 1.x upgrade now.
