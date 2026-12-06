# Variation Generator — Vertex AI Migration & Concurrency Fix

**Status**: open
**Priority**: P1 — not ship-blocking, but a major UX improvement
**Owner**: TBD
**Depends on**: nothing (independent of `llm-resilience-and-rate-limits.md`, can run before, after, or in parallel)

## Problem

Variation generation currently takes around 2 minutes per request. This is unacceptable UX — users waiting on test variations expect near-real-time feedback, and the current latency is long enough that operators assume the request hung.

Two compounding causes have been identified by reading the code (`src/workflows/variation-generator/gemini.ts`):

1. **`generateBatch` fires all hypotheses in parallel with no concurrency cap.** Lines 105-118 use `Promise.all(hypotheses.map(generateVariation))`. When 4-6 variations are generated together they all hit the direct Gemini public API simultaneously, which during peak hours triggers throttling — so each parallel request lands on a queued/throttled server-side path and individual latencies inflate. Counter-intuitively, fewer concurrent calls is often faster than more during congestion.

2. **The direct public Gemini API is congested during US business hours**, exactly the same root cause as the analytical-path rate limits. Direct public APIs share global capacity that backs up at peak times. `gemini-3.1-flash-image-preview` (Nano Banana 3.1) on the direct API is particularly affected because image generation has more aggressive per-account throttling than text.

The fix is two-part: cap concurrency on `generateBatch` (provider-independent quick win) and migrate the variation generator's Gemini calls to **Vertex AI**, where the same model runs on isolated Google Cloud quota that scales with the project.

## Diagnosis to confirm before coding

Before merging this task, the executing agent should pull the variation-generator log lines from the last several slow generations and confirm WHICH cause dominates:

```
grep -E "gemini-variation:.*attempt" logs/testa-agent.log | tail -50
```

Look for `attempt 1/3 failed` lines preceding successful generations. If most slow generations had retries, congestion is the dominant cause and Vertex is the primary fix. If most slow generations were single calls that took 90-120s end to end, model latency under load is the cause and Vertex still helps modestly while concurrency-capping helps independently. Either way, both fixes are worth applying — the order of magnitude of impact just shifts.

If Datadog has the log data instead of disk: query `service:testa-agent @event:LLM_CALL_FAILED provider:gemini` grouped by `outcome` for the last 7 days. If `rate_limit` or `overloaded` dominates, that's the congestion signal.

## Goals (success criteria)

- p50 single-variation generation latency drops below 25 seconds
- p95 single-variation generation latency drops below 60 seconds
- p99 stays under 2 minutes (the current p50)
- Zero regressions in image quality — the same hypothesis + screenshot must produce visually equivalent variations after migration
- All existing variation-generator tests pass

## What is already good — DO NOT change

- `src/workflows/variation-generator/gemini.ts` retry logic (`callWithRetry` with 503/429/UNAVAILABLE/timeout retryability — well-targeted)
- The 5-minute per-attempt timeout — keep it
- The variation result shape (`VariationResult { hypothesis, imageBase64 }`)
- `src/workflows/variation-generator/steps/generate-variations-step.ts` and the rest of the workflow plumbing
- The model choice — keep `gemini-3.1-flash-image-preview` as the default. An Imagen 4 benchmark is suggested below as optional but it must NOT be the default in this PR
- The variation-runner concurrency cap (`MAX_CONCURRENT_VARIATIONS = 3`) in `src/cro/shared/variation-runner.ts` — a different layer of batching, leave it alone
- `GEMINI_API_KEY_NEW` env var — keep it as the fallback / direct-API path so the migration can be reverted via env flag

## Human setup status

**Already completed by the owner.** The owner has:

1. Created / selected a Google Cloud project and noted its project ID
2. Enabled `aiplatform.googleapis.com` (displayed in the new console as "Agent Platform API" — same underlying service, recent rebrand)
3. Created a project-scoped API key from APIs & Services → Credentials in the Cloud Console
4. Stored the API key plus project ID and location in a secure place ready to be added to `.env` / Fly secrets

The executing agent only needs to know the env-var names below; the values are owner-supplied at deploy time.

**Required env vars (single source of truth — referenced from `src/config.ts`):**

```
# Vertex AI access for image generation. Use a Cloud Console API key
# (format: AIzaSy...) restricted to aiplatform.googleapis.com.
GCP_API_KEY=
GCP_PROJECT_ID=
GCP_LOCATION=europe-west4
```

**Why API key instead of service account JSON**: this codebase doesn't need IAM-scoped audit/compliance, and Vertex AI accepts API keys for foundation-model invocation via the `@google/genai` SDK in Vertex mode. API keys collapse the credential surface from a multi-line JSON file (which needs base64 encoding for Fly secrets and a runtime bootstrap step) to a single string env var. Less code, fewer moving parts, same Vertex quota pool.

**Local `.env`** — owner adds the three values directly.

**Fly.io** — owner runs once:

```
fly secrets set GCP_API_KEY=AIzaSy... GCP_PROJECT_ID=<project-id> GCP_LOCATION=europe-west4
```

No bootstrap step, no JSON file, no base64. `fly secrets set` rolls a new release automatically.

## Implementation plan (in priority order)

### Step 1: cap concurrency on `generateBatch` (provider-independent quick win)

**File**: `src/workflows/variation-generator/gemini.ts`

Replace the `Promise.all` in `generateBatch` (lines 105-118) with the project's existing `pLimit` helper:

```ts
import { pLimit } from "../funnel-crawl/crawler/async-utils.js";

export const VARIATION_CONCURRENCY = 2;

export async function generateBatch(
  client: GoogleGenAI,
  model: string,
  base64: string,
  mimeType: string,
  hypotheses: readonly string[],
): Promise<readonly VariationResult[]> {
  const tasks = hypotheses.map(
    (h) => () => generateVariation(client, model, base64, mimeType, h),
  );
  return await pLimit(VARIATION_CONCURRENCY, tasks);
}
```

Note that `pLimit` takes task factories `() => Promise<T>`, not promises, so each hypothesis must be wrapped in a thunk (the `() =>`). Order is preserved.

The concurrency value should be 2, configurable via env. Add to `.env.example`:

```
# Max concurrent image generation calls per batch. Lower values trade
# throughput for per-call latency under congestion. Default 2.
VARIATION_GENERATION_CONCURRENCY=2
```

Add the env read to `src/config.ts` under a new `VARIATION` block.

This step is independent of the Vertex migration and can ship on its own. If migration is delayed, this alone will help.

### Step 2: switch the variation generator's Gemini client to Vertex mode

**Good news**: `@google/genai` (already a dependency at v1.50.1) supports both direct Gemini API and Vertex AI from the same SDK. The owner's API key is from the Cloud Console with `aiplatform.googleapis.com` enabled, so it can be used in Vertex Express Mode by combining `apiKey` with `vertexai: true` at SDK init.

No bootstrap step is needed — the API key is a single env var that Fly secrets handle natively.

**File**: `src/cro/shared/gemini.ts`

```ts
import { GoogleGenAI } from "@google/genai";

export interface GeminiClientOptions {
  /**
   * "vertex" routes calls through Vertex AI using GCP_API_KEY +
   * GCP_PROJECT_ID + GCP_LOCATION (Vertex Express Mode with API key auth).
   * "direct" uses the public Gemini API with GEMINI_API_KEY_NEW.
   * Default: "vertex" when GCP_API_KEY is set, else "direct".
   */
  readonly mode?: "direct" | "vertex";
  readonly apiKey?: string;
  readonly project?: string;
  readonly location?: string;
}

export function createGeminiClient(opts: GeminiClientOptions = {}): GoogleGenAI {
  const mode = opts.mode ?? (process.env["GCP_API_KEY"] ? "vertex" : "direct");

  if (mode === "vertex") {
    const apiKey = opts.apiKey ?? process.env["GCP_API_KEY"];
    const project = opts.project ?? process.env["GCP_PROJECT_ID"];
    const location = opts.location ?? process.env["GCP_LOCATION"] ?? "europe-west4";
    if (!apiKey) {
      throw new Error(
        "GCP_API_KEY required for Vertex mode. Set GCP_API_KEY in env or pass opts.apiKey.",
      );
    }
    if (!project) {
      throw new Error(
        "GCP_PROJECT_ID required for Vertex mode. Set GCP_PROJECT_ID in env or pass opts.project.",
      );
    }
    return new GoogleGenAI({ vertexai: true, apiKey, project, location });
  }

  const directKey = opts.apiKey ?? process.env["GEMINI_API_KEY_NEW"];
  if (!directKey) {
    throw new Error(
      "GEMINI_API_KEY_NEW required for direct mode. Set the env var or pass opts.apiKey.",
    );
  }
  return new GoogleGenAI({ apiKey: directKey });
}

export type { GoogleGenAI };
```

Update every caller of `createGeminiClient` to use the new signature. Grep for `createGeminiClient` to find them all — there's typically one in the variation-generator initialization.

The SDK's `client.models.generateContent` signature is identical between modes, so the actual call site in `src/workflows/variation-generator/gemini.ts` (line 66-77) needs zero changes. **Verify this** by running the test suite — if Vertex needs different parameter shapes for `imageConfig`, adapt accordingly.

**Verification that calls actually hit Vertex (not direct Gemini)**: after deploying, the Cloud Console's Vertex AI dashboard should show prediction request counts increasing for the configured location (`europe-west4`). If counts stay at zero while the app appears to work, calls are silently falling back to direct Gemini API and the rate-limit fix is not in effect.

### Step 4: verify model IDs work on Vertex

The model string `gemini-3.1-flash-image-preview` should work on Vertex with the `vertexai: true` client, but Vertex sometimes requires fully-qualified model names like `publishers/google/models/gemini-3.1-flash-image-preview`. The unified `@google/genai` SDK normally handles this transparently, but if calls fail with model-not-found errors after migration:

1. Check the Vertex AI Model Garden in Console for the exact model ID
2. Add a model-name translation in `src/config.ts` similar to the `bedrockModelId` helper from the resilience task
3. Update the default in `src/workflows/variation-generator/gemini.ts` line 4 if the snapshot ID differs

### Step 5: optional — benchmark Imagen 4 Fast as an alternative

Vertex exposes Imagen 4 models that aren't on the direct Gemini API. `imagen-4.0-fast-generate-001` is significantly faster than Nano Banana for similar visual quality.

Do NOT switch the default model in this PR. Instead, add a side-by-side benchmark script under `scripts/benchmark-image-models.ts` that:

1. Generates 5 sample variations using the current default (`gemini-3.1-flash-image-preview`)
2. Generates the same 5 variations using `imagen-4.0-fast-generate-001`
3. Logs per-call latency, total time, and writes both image sets to disk for visual comparison
4. Reports model selection trade-offs in a markdown summary

After this PR ships, the owner reviews the benchmark output and decides whether to flip the default in a follow-up. Image-generation model choice is a quality call that should not be made unilaterally by an automated agent.

## File-level change checklist

- [ ] `.env.example` — add `GCP_API_KEY`, `GCP_PROJECT_ID`, `GCP_LOCATION`, `VARIATION_GENERATION_CONCURRENCY` with comments
- [ ] `src/config.ts` — add a `VARIATION` block reading `VARIATION_GENERATION_CONCURRENCY` (default 2)
- [ ] `src/cro/shared/gemini.ts` — replace `createGeminiClient` with the dual-mode factory (Vertex Express Mode via API key)
- [ ] `src/workflows/variation-generator/gemini.ts` — `pLimit(VARIATION_CONCURRENCY)` in `generateBatch`
- [ ] `tests/workflows/variation-generator/gemini.test.ts` (or new) — verify factory returns vertex client when `GCP_API_KEY` set, falls back to direct when only `GEMINI_API_KEY_NEW` set, and throws when neither is set
- [ ] `tests/workflows/variation-generator/gemini.test.ts` — add a test confirming `generateBatch` respects `VARIATION_CONCURRENCY` (e.g. by counting peak in-flight calls during a mocked batch)
- [ ] `scripts/benchmark-image-models.ts` (optional, Step 5) — benchmark script
- [ ] `README.md` — note Vertex setup requirement under Deploying

**Service-account fallback (if Vertex Express Mode doesn't route to Vertex quota)**: if the post-deploy verification step shows that calls are still hitting direct Gemini quota despite using `vertexai: true`, the executing agent should add the service-account credential path back. Steps for that fallback are kept in git history of this file (pre-rewrite revision) and consist of: create a service account with `roles/aiplatform.user`, download JSON key, base64-encode for Fly secrets, decode in a `bootstrapGcpCredentials` function at startup, set `GOOGLE_APPLICATION_CREDENTIALS` to the decoded file path, and switch the SDK init to `new GoogleGenAI({ vertexai: true, project, location })` without an `apiKey`.

## Verification steps for the executing agent

1. `pnpm lint` — must pass
2. `pnpm test` — all tests must pass; new tests added per implementation steps
3. With `GCP_PROJECT_ID` set in `.env`, run a real variation generation manually:
   ```
   curl -X POST http://localhost:3000/<variation endpoint> -d '<test payload>'
   ```
   Confirm the response contains valid base64 image data
4. Visual sanity check: open the returned image in a viewer and confirm it's a reasonable variation (not corrupt, not a different model's style)
5. Latency check: time 10 sequential single-variation calls, log p50/p95
6. Concurrency check: trigger a batch with 5 hypotheses, confirm via logs that no more than `VARIATION_CONCURRENCY` calls are in flight at any point
7. Fall-back check: temporarily unset `GCP_PROJECT_ID` and confirm the direct-API fallback still works (so reverts via env are safe)
8. Deploy to Fly.io with the new secrets, run a real audit's variation generation
9. After 24 hours of production traffic, pull p50/p95 from Datadog and compare to baseline

## Out of scope

- Migrating the analytical Claude paths to anything (covered by `llm-resilience-and-rate-limits.md`)
- Switching the default model from Nano Banana 3.1 to Imagen 4 — only benchmarked here, decision deferred
- Image post-processing or style consistency improvements
- Cost optimization (Vertex pricing is similar to direct API — not a savings play, a reliability play)
- Anything outside the variation-generator's call to Gemini (other Gemini consumers, if any, stay on direct API for this PR — there should be none, but verify with `grep -rn "createGeminiClient" src/`)
