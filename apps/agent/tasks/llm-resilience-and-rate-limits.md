# LLM Resilience & Rate-Limit Fixes

**Status**: open
**Priority**: P0 — blocks shipping
**Owner**: TBD

## Problem

testa-agent is unreliable during US business hours (Lithuanian workday evenings). Two distinct symptoms:

1. **Severe lag** — LLM calls take much longer than usual or queue behind rate-limit retries.
2. **Outright failures** — pipelines abort partway through with `RetryExhaustedError` or unhandled rate-limit errors that don't retry.

Both are products of the current LLM call architecture, not bugs in business logic.

## Root cause analysis (verified against the codebase)

1. **Direct public Anthropic API only** (`new Anthropic({ apiKey })` in `src/ai/claude-client.ts` and `src/cro/shared/claude-cro.ts`). No Bedrock, no Vertex. Direct public APIs share global capacity that congests during US business hours. The previous Gemini analytical fallback was removed (see comment in `src/cro/shared/gemini.ts`), so when Anthropic backs up there is no Plan B.

2. **`ClaudeClient.complete()` has no retry around the SDK call.** `src/ai/claude-client.ts` lines 107-119 wrap `client.messages.create` only in `withLlmCall` (observability). When a single round in a multi-round agent loop hits a transient 429/529, the entire loop dies with no retry. CRO and roadmap paths use `callWithRetry` correctly; the core ClaudeClient does not.

3. **No prompt caching anywhere.** `grep -rn "cache_control" src/` returns zero hits. System prompts and tool schemas — which are stable across rounds in every agent loop — are sent uncached on every call. Adding `cache_control: { type: "ephemeral" }` blocks on system messages and tool definitions roughly halves input TPM consumption.

4. **`runBatchedAnalysis` Phase 1 fires all batches in parallel without `pLimit`.** `src/cro/shared/batch-analysis.ts` lines 274-284 use `Promise.all(batchPromises)` with no concurrency cap. For a 200-page audit at `DEFAULT_BATCH_SIZE=30`, that's 7 concurrent Sonnet vision calls — a rate-limit certainty during peak hours. Compare with the orchestrator's per-page tasks at `src/cro/orchestrator.ts:1209` which correctly use `pLimit(CONCURRENCY=3)`.

5. **No global in-flight semaphore.** Crawl-phase visual analyses (concurrency 3), per-page Haiku classifications, and post-crawl batched analysis can stack — there's no single limiter tying them together.

## Goals (success criteria)

- testa-agent runs reliably during US business hours / Lithuanian evenings — measured by `LLM_CALL_FAILED` events with `outcome=rate_limit` dropping by >80% in Datadog over a workday-evening test window.
- A single transient 429 in any round of any agent loop never aborts the run.
- Existing CRO audits continue to pass all vitest tests after migration.
- Production audits run end-to-end without manual intervention during peak hours.

## What is already good — DO NOT remove or refactor

- `src/cro/shared/call-with-retry.ts` — well-designed retry wrapper with exponential backoff, retryability classification, hard timeout via `withTimeout`, and `RetryExhaustedError` carrying full attempt history. Reuse it everywhere.
- `src/observability/llm-instrument.ts` — `withLlmCall` plus `classifyError` (rate_limit / overloaded / timeout / auth / invalid_response / error). Keep the wrapper position; the new retry layers should sit OUTSIDE `withLlmCall` so observability still records every individual attempt with its outcome.
- `src/cro/shared/claude-cro.ts` `generateWithClaude()` — primary call + repair fallback for malformed JSON. Don't touch the repair logic.
- `src/workflows/funnel-crawl/llm/run-scout.ts` — its custom 429/529-only retry is fine. Could be unified with `callWithRetry` later but not in this task.
- `src/config.ts` model registry pattern — single source of truth for model strings.
- Datadog observability and the `outcome` classification — this is how we'll verify the fix worked.

### CRITICAL: variation generator Gemini path stays intact

The "Gemini exit" referenced in `src/cro/shared/gemini.ts` is specific to the **analytical text paths** (analysis / iterate / roadmap) which were migrated to Claude. The **image generation path is still on Gemini and must remain on Gemini** — this is load-bearing functionality, not legacy code.

Do NOT modify, refactor, or remove:

- `src/cro/shared/gemini.ts` — the bare `createGeminiClient` factory. It exists exclusively to serve the variation generator's image generation (Imagen / Nano Banana via `@google/genai`).
- `src/workflows/variation-generator/gemini.ts` — calls Gemini for image generation, already wrapped with `callWithRetry`. Leave it alone.
- Any code under `src/workflows/variation-generator/` — its provider choice is intentional and unrelated to this task.
- `GEMINI_API_KEY_NEW` in `.env.example` — required by the variation generator. Do not rename or remove.

The Bedrock migration in this task touches only **Claude** call sites for analytical paths. Gemini for image generation is out of scope and must continue to work after this change.

If Tier 2 brings back Gemini for analytical fallback (deferred), it should use **Vertex AI** with a separate client instance — do not piggyback on the variation generator's direct Gemini API client. Image generation and analytical fallback are independent concerns; mixing them would couple two unrelated subsystems.

## Implementation plan (in priority order)

### Tier 1 — required for ship

#### 1. Migrate Anthropic Sonnet calls to AWS Bedrock

**Why**: Bedrock has separate quota that scales with the AWS account, plus regional capacity (eu-central-1 is closest to Lithuania). This single change usually eliminates the evening lag by routing analytical traffic away from the congested public API pool.

**Approach**:

- Add `@anthropic-ai/bedrock-sdk` as a dependency: `pnpm add @anthropic-ai/bedrock-sdk`.
- Add a provider abstraction so call sites don't hard-code `new Anthropic({ apiKey })`. Suggested location: `src/ai/anthropic-provider.ts` exporting a factory:
  ```ts
  export type AnthropicProvider = "direct" | "bedrock";
  export function createAnthropicClient(opts?: { provider?: AnthropicProvider }): Anthropic | AnthropicBedrock { ... }
  ```
  The Bedrock SDK's surface is intentionally compatible with `@anthropic-ai/sdk` for the `messages.create` call shape, so call sites can stay untyped on the union or use a shared interface.
- Provider selection driven by env: `LLM_PROVIDER=bedrock` (default) | `direct`. Add `BEDROCK_REGION` (default `eu-central-1`).
- Update model strings in `src/config.ts` so Bedrock model IDs are derived from the existing model strings (e.g. `claude-sonnet-4-5-20250929` → `eu.anthropic.claude-sonnet-4-5-20250929-v1:0` for cross-region inference). Add a helper `bedrockModelId(modelName: string): string`.
- Migrate the two call sites currently doing `new Anthropic({ apiKey })`:
  - `src/ai/claude-client.ts` constructor
  - `src/cro/shared/claude-cro.ts` (called via `generateWithClaude(client, ...)` — the `client` is created upstream)
  - Find all upstream `new Anthropic` instantiations: grep `new Anthropic\b` and route through the factory.
- Keep Haiku on direct API initially (set per-model provider or just use direct for `claudeHaiku`/`funnelCrawl` model strings) — funnel-crawl Haiku usage seems less rate-pressured per Datadog. Make this configurable so we can flip Haiku to Bedrock later.

**`.env.example` additions**:
```
# LLM provider selection. "bedrock" routes Sonnet calls through AWS Bedrock
# for higher rate limits during peak hours. Set "direct" to keep using the
# public Anthropic API.
LLM_PROVIDER=bedrock
BEDROCK_REGION=eu-central-1

# AWS credentials — required when LLM_PROVIDER=bedrock. Read by the AWS SDK
# from the standard env vars.
AWS_ACCESS_KEY_ID=
AWS_SECRET_ACCESS_KEY=
```

**Tests**: add a vitest spec verifying that `createAnthropicClient` returns the right client type per env config. Don't make real Bedrock calls in tests — mock the constructors.

#### 2. Add `callWithRetry` to `ClaudeClient.complete()`

**Why**: a single transient 429 in any round of a 20-round agent loop currently aborts the entire run. This is the source of much of the "outright failures" symptom.

**Approach**: in `src/ai/claude-client.ts` line 108-119, wrap the `client.messages.create` call (currently inside `withLlmCall`) in `callWithRetry`. The retry layer should sit OUTSIDE `withLlmCall` so each individual attempt is logged separately:

```ts
const response = await callWithRetry(
  () => withLlmCall(
    { provider: "claude", model: this.model, op: "complete" },
    () => this.client.messages.create({ ... }),
  ),
  {
    label: `claude:${this.model}:complete:round-${round}`,
    timeoutMs: 5 * 60 * 1000,
    maxAttempts: 3,
    backoffMs: [10_000, 30_000],
    logger: { info: ..., warning: ..., error: ... },
  },
);
```

Use the project's `pino` logger via `createLogger("claude-client")` rather than `console.log`.

**Tests**: add a spec that mocks the SDK to throw a 429 on the first call and succeed on the second; verify `complete()` returns the success without aborting. Use the existing test utilities — see `tests/ai/` for the pattern.

#### 3. Add prompt caching to stable system prompts and tool schemas

**Why**: input TPM is the primary scarce resource and most of it is currently wasted re-sending stable content. Cache hits also reduce latency per call.

**Approach**: Anthropic prompt caching marks specific blocks with `cache_control: { type: "ephemeral" }`. Cache hits last 5 minutes by default and the same prompt content within that window costs ~10% of normal input tokens.

Apply caching to:
- **System prompt blocks** in `ClaudeClient.complete()` and `generateWithClaude()` — convert the string `system` parameter into the structured form:
  ```ts
  system: [
    { type: "text", text: opts.system, cache_control: { type: "ephemeral" } },
  ]
  ```
- **Tool schemas** in `ClaudeClient.complete()` — when tools are passed, the entire tool array can be cached by adding `cache_control` to the LAST tool in the array (Anthropic's caching is positional — everything before and including the marked block becomes a cache breakpoint).
- **Large stable user-message prefixes** if any exist (e.g. business context blocks in CRO synthesis). Audit `src/cro/shared/prompts.ts` and apply caching to the static portions.

Verify cache hits via the response: `response.usage.cache_creation_input_tokens` and `response.usage.cache_read_input_tokens` should appear after the second call within 5 minutes. Surface these in `withLlmCall` logging so we can track cache hit rate in Datadog.

**Tests**: add an assertion in a spec that the system parameter is structured-form (not bare string) when passed through `complete()`.

### Tier 2 — should ship in same PR if time permits

#### 4. Add `pLimit` to `runBatchedAnalysis` Phase 1

**File**: `src/cro/shared/batch-analysis.ts` lines 274-284.

Replace `await Promise.all(batchPromises)` with the existing `pLimit` helper:

```ts
import { pLimit } from "../../workflows/funnel-crawl/crawler/async-utils.js";

const PHASE1_CONCURRENCY = 2;
const observations = await pLimit(
  PHASE1_CONCURRENCY,
  Array.from({ length: numBatches }, (_, i) => () => observeBatch(...)),
);
```

Note that `observeBatch` is currently called eagerly (synchronously building the promise array). The `pLimit` helper expects task factories `() => Promise<T>` not promises, so the loop body needs to wrap each call in a thunk.

#### 5. Global in-flight semaphore for Anthropic calls

**Why**: prevents the orchestrator's reactive visual analysis (during crawl) + Haiku classifications + post-crawl batched analysis from collectively exceeding the rate limit even when each phase respects its own cap.

**Approach**: add a singleton `pLimit(N)` instance shared across the codebase, e.g. `src/ai/global-semaphore.ts`:

```ts
const ANTHROPIC_GLOBAL_CONCURRENCY = parseInt(process.env.ANTHROPIC_GLOBAL_CONCURRENCY ?? "5", 10);
export const anthropicGate = pLimit_async_wrapper(ANTHROPIC_GLOBAL_CONCURRENCY);
```

The existing `pLimit` returns a results array — for a global gate we need a per-call wrapper instead. Either implement a small wrapper (semaphore pattern with `acquire()`/`release()`) or use the `p-limit` npm package which already exposes a per-call API: `pnpm add p-limit`. (It's already a transitive dep — see node_modules.)

Wrap every `client.messages.create` call site (or the inside of `withLlmCall`) with `await anthropicGate(() => ...)`. Easiest insertion point: inside `withLlmCall` itself, gated by a flag so non-Anthropic providers aren't affected.

**Default value**: 5 concurrent. Override via `ANTHROPIC_GLOBAL_CONCURRENCY`.

#### 6. Optional: bring back Gemini-via-Vertex as fallback for Sonnet analytical paths

Defer this if the Bedrock migration alone solves the symptom. If failures persist, add a fallback path: when `withLlmCall`'s error is classified as `rate_limit` or `overloaded`, retry with a Gemini equivalent via Vertex. This effectively reverses the "Gemini exit" but only as a Plan-B.

Add a new module `src/ai/fallback-router.ts` that wraps `generateWithClaude` and falls back when `callWithRetry` exhausts on retryable outcomes. Out of scope for this task unless rate limits persist after Tier 1.

### Tier 3 — operational verification

#### 7. Pull failure outcome distribution from Datadog before/after

Before merging, run a Datadog query for the last 7 days:

```
service:testa-agent @event:LLM_CALL_FAILED
| stats count by outcome
```

This tells us which failure mode actually dominates. If `rate_limit` dominates → Tier 1 fixes are correct. If `timeout` dominates → upstream networking is the issue, possibly stuck connections (different fix). If `overloaded` dominates → Bedrock helps but Vertex-Gemini fallback is needed.

After deploying, run the same query for the next 7 days and compare. This is the success metric.

## File-level change checklist

- [ ] `package.json` — add `@anthropic-ai/bedrock-sdk`, `p-limit`
- [ ] `src/ai/anthropic-provider.ts` — new file, factory
- [ ] `src/ai/claude-client.ts` — use factory, add `callWithRetry`, add prompt caching, log cache hit metrics
- [ ] `src/cro/shared/claude-cro.ts` — use factory, add prompt caching to system + schema-hint
- [ ] `src/cro/shared/batch-analysis.ts` — `pLimit` Phase 1 batch dispatch
- [ ] `src/ai/global-semaphore.ts` — new file (Tier 2)
- [ ] `src/observability/llm-instrument.ts` — surface `cache_creation_input_tokens` / `cache_read_input_tokens` in logs
- [ ] `src/config.ts` — Bedrock region env, provider selection, model-ID translation helper
- [ ] `.env.example` — document new env vars
- [ ] `tests/ai/claude-client.test.ts` (or new) — retry behavior, cache marker presence
- [ ] `README.md` — note about Bedrock setup requirement (link to setup section below)

## Verification steps for the executing agent

After implementation:

1. `pnpm lint` — must pass
2. `pnpm test` — all existing tests must pass; new tests added per implementation steps
3. Manual smoke test against a small URL: `npx tsx src/index.ts run echo -p '{"message":"hi"}'` (sanity)
4. Manual CRO audit against a real test URL with `LLM_PROVIDER=bedrock` set — verify `LLM_CALL_COMPLETED` events show `provider=claude` and the call completed
5. Check that `cache_read_input_tokens` shows up in logs after 2nd call within 5 min
6. Deploy to fly.io with new env vars set via `fly secrets set`
7. Run a real audit during US business hours — verify it completes
8. Pull Datadog `LLM_CALL_FAILED` distribution at +24h and compare to baseline

## Out of scope for this task

- Unifying `runScout`'s custom retry with `callWithRetry` (it works fine)
- Adding Vertex-Gemini fallback (Tier 2, defer unless needed)
- Resumable execution / checkpointing of in-flight audits (separate task)
- UI / console changes
- Migrating Haiku calls to Bedrock (can be a follow-up — direct API for Haiku is less pressured)
- Migrating the variation-generator Gemini image-generation path to Vertex (separate task — purely a reliability improvement, not part of the rate-limit fix)
- Anything under `src/workflows/variation-generator/` — leave the entire subtree alone
