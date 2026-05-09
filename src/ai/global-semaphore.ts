/**
 * Global concurrency gate for Anthropic calls.
 *
 * Why:
 *   The orchestrator's reactive visual analysis (during crawl), per-page
 *   Haiku classification, and post-crawl batched analysis each respect
 *   their own concurrency caps independently. They can also stack at
 *   peak — e.g. a second audit kicks off while the first is in synthesis
 *   — and collectively exceed the Anthropic rate limit. A single
 *   process-wide cap below all of those gives the rate limit a hard
 *   ceiling regardless of which paths are concurrently active.
 *
 * Where it plugs in:
 *   `withLlmCall` in `src/observability/llm-instrument.ts` wraps every
 *   outbound LLM call. The gate is acquired only for `provider === "claude"`
 *   so non-Anthropic providers (variation generator's Gemini calls) aren't
 *   throttled by an unrelated semaphore.
 *
 * Tunable:
 *   `ANTHROPIC_GLOBAL_CONCURRENCY` env var. Default 5.
 */

import pLimit from "p-limit";

const DEFAULT_CONCURRENCY = 5;

const concurrency = (() => {
  const raw = process.env["ANTHROPIC_GLOBAL_CONCURRENCY"];
  const n = raw ? Number(raw) : NaN;
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_CONCURRENCY;
})();

const gate = pLimit(concurrency);

/**
 * Wrap a function so its execution is throttled by the global Anthropic
 * gate. No-op when the gate isn't congested — adds at most one
 * microtask of overhead per call.
 */
export function withAnthropicGate<T>(fn: () => Promise<T>): Promise<T> {
  return gate(fn);
}

/** For tests / observability — read the configured cap. */
export function getAnthropicGateConcurrency(): number {
  return concurrency;
}

/** For tests / observability — read the count of in-flight + queued tasks. */
export function getAnthropicGateActive(): number {
  return gate.activeCount + gate.pendingCount;
}
