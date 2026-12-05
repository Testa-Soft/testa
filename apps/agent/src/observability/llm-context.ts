/**
 * Ambient LLM call context — an `AsyncLocalStorage` wrapper that lets the
 * orchestrator tag every nested LLM call with `auditId` / `jobId` /
 * `taskName` without changing any of the agent / service call sites.
 *
 * Pattern: the audit runner (`audit/runner.ts`) wraps the orchestrator
 * invocation in `runWithLlmContext({ auditId, jobId }, () => …)`. Anything
 * that runs inside that callback — agents, services, repair calls, gemini
 * fallbacks — picks up the same context implicitly. `withLlmCall` reads
 * the ambient context and merges it into the explicit ctx so persistence
 * works automatically.
 *
 * Explicit ctx fields always win — call sites that already pass auditId
 * keep their precedence.
 */

import { AsyncLocalStorage } from "node:async_hooks";

export interface AmbientLlmContext {
  readonly auditId?: string;
  readonly jobId?: string;
  readonly taskName?: string;
  /**
   * Website under audit. Carried so every log line inside a run is
   * filterable by URL, not just by id. Set once at the top of the run.
   */
  readonly url?: string;
  /**
   * The analysis id testa generates and returns to callers — the SAME value
   * crobot logs as `analysis_id`. Set by the orchestrator once generated, so
   * logs from both services join on it. (Distinct from `auditId`, which is
   * the internal audit *job* id used by the llm_call_log recorder.)
   */
  readonly analysisId?: string;
  /** The roadmap id — the value crobot logs as `roadmap_id`. */
  readonly roadmapId?: string;
}

const als = new AsyncLocalStorage<AmbientLlmContext>();

/**
 * Run `fn` with the given context attached to the current async chain.
 * Nested `runWithLlmContext` calls layer on top — fields not present in
 * the inner ctx fall through to the outer.
 */
export async function runWithLlmContext<T>(
  ctx: AmbientLlmContext,
  fn: () => Promise<T>,
): Promise<T> {
  const outer = als.getStore();
  const merged: AmbientLlmContext = {
    auditId: ctx.auditId ?? outer?.auditId,
    jobId: ctx.jobId ?? outer?.jobId,
    taskName: ctx.taskName ?? outer?.taskName,
    url: ctx.url ?? outer?.url,
    analysisId: ctx.analysisId ?? outer?.analysisId,
    roadmapId: ctx.roadmapId ?? outer?.roadmapId,
  };
  return als.run(merged, fn);
}

/** Returns the active ambient context, or `undefined` outside any wrap. */
export function getAmbientLlmContext(): AmbientLlmContext | undefined {
  return als.getStore();
}

/**
 * Flatten the ambient context into structured log fields, omitting anything
 * unset. Used as the pino `mixin` (see `logger.ts`) so EVERY log line emitted
 * inside a run is tagged, filterable, and JOINABLE with crobot's logs.
 *
 * Field names deliberately mirror crobot's Laravel log context conventions
 * (snake_case; `analysis_id` / `roadmap_id` are the exact keys crobot logs
 * for the ids testa returns) so a single query works across both services:
 *   analysis_id  — cross-service join key (crobot logs the same value)
 *   roadmap_id   — cross-service join key (roadmap runs only)
 *   url          — audited website
 *   task_name    — pipeline stage
 *   job_id       — testa-internal job id (no crobot equivalent; for our own filtering)
 * Returns `{}` outside any run.
 */
export function ambientLogFields(): Record<string, string> {
  const ctx = als.getStore();
  if (!ctx) return {};
  const fields: Record<string, string> = {};
  if (ctx.analysisId) fields["analysis_id"] = ctx.analysisId;
  if (ctx.roadmapId) fields["roadmap_id"] = ctx.roadmapId;
  if (ctx.url) fields["url"] = ctx.url;
  if (ctx.taskName) fields["task_name"] = ctx.taskName;
  if (ctx.jobId) fields["job_id"] = ctx.jobId;
  return fields;
}
