/**
 * Global per-provider concurrency gates for LLM calls.
 *
 * Why:
 *   The orchestrator's reactive visual analysis (during crawl), per-page
 *   Haiku classification, and post-crawl batched analysis each respect
 *   their own concurrency caps independently. They can also stack at
 *   peak — e.g. a second audit kicks off while the first is in synthesis
 *   — and collectively exceed the provider's rate limit. A single
 *   process-wide cap below all of those gives the rate limit a hard
 *   ceiling regardless of which paths are concurrently active.
 *
 *   Anthropic and Gemini have INDEPENDENT quotas, so each gets its own gate.
 *   Before this, only Anthropic was gated and every Gemini call (the
 *   `CRO_PROVIDER=gemini` path and cross-provider fallback) ran ungated —
 *   concurrent roadmaps could blow the Gemini token limit with no backstop.
 *
 * Where it plugs in:
 *   `withLlmCall` in `src/observability/llm-instrument.ts` wraps every
 *   outbound LLM call and routes it to the gate for its `provider`.
 *
 * Tunable:
 *   `ANTHROPIC_GLOBAL_CONCURRENCY` (default 5) and `GEMINI_GLOBAL_CONCURRENCY`
 *   (default 4, via config `GATES`).
 */

import pLimit from 'p-limit';
import { GATES } from '../config.js';

const DEFAULT_ANTHROPIC_CONCURRENCY = 5;

const anthropicConcurrency = (() => {
  const raw = process.env['ANTHROPIC_GLOBAL_CONCURRENCY'];
  const n = raw ? Number(raw) : Number.NaN;
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_ANTHROPIC_CONCURRENCY;
})();

const geminiConcurrency = GATES.geminiConcurrency;

const anthropicGate = pLimit(anthropicConcurrency);
const geminiGate = pLimit(geminiConcurrency);

/**
 * Wrap a function so its execution is throttled by the global Anthropic
 * gate. No-op when the gate isn't congested — adds at most one
 * microtask of overhead per call.
 */
export function withAnthropicGate<T>(fn: () => Promise<T>): Promise<T> {
  return anthropicGate(fn);
}

/** Wrap a function so its execution is throttled by the global Gemini gate. */
export function withGeminiGate<T>(fn: () => Promise<T>): Promise<T> {
  return geminiGate(fn);
}

/** For tests / observability — read the configured cap. */
export function getAnthropicGateConcurrency(): number {
  return anthropicConcurrency;
}

/** For tests / observability — read the count of in-flight + queued tasks. */
export function getAnthropicGateActive(): number {
  return anthropicGate.activeCount + anthropicGate.pendingCount;
}

/** For tests / observability — read the configured Gemini cap. */
export function getGeminiGateConcurrency(): number {
  return geminiConcurrency;
}

/** For tests / observability — read the count of in-flight + queued Gemini tasks. */
export function getGeminiGateActive(): number {
  return geminiGate.activeCount + geminiGate.pendingCount;
}
