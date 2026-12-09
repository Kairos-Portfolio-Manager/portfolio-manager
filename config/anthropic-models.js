/**
 * Single source for which Claude model each PM call site uses, plus the
 * thinking-effort and token ceilings that go with them.
 *
 * Why this exists: Opus 5.5 / Sonnet 5.5 always think (thinking cannot be
 * disabled) and thinking tokens count against max_tokens, so a model id and its
 * max_tokens/effort must move together. Every value is env-overridable, which
 * makes rollback to the previous generation an env change plus
 * `npm run deploy:restart` — no code revert. Pricing for any model used here
 * must exist in lib/anthropic-pricing.js or the call is refused before it is made.
 */

export const OPUS_MODEL = "claude-opus-5-5";
export const SONNET_MODEL = "claude-sonnet-5-5";

const EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);

export function modelFromEnv(env, key, fallback) {
  return String(env?.[key] ?? "").trim() || fallback;
}

export function effortFromEnv(env, key, fallback) {
  const value = String(env?.[key] ?? "").trim().toLowerCase();
  return EFFORTS.has(value) ? value : fallback;
}

export function boundedIntFromEnv(env, key, fallback, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
  const parsed = Number(String(env?.[key] ?? "").trim());
  if (!Number.isInteger(parsed) || parsed < min) return fallback;
  return Math.min(parsed, max);
}
