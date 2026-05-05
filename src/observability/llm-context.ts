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
  };
  return als.run(merged, fn);
}

/** Returns the active ambient context, or `undefined` outside any wrap. */
export function getAmbientLlmContext(): AmbientLlmContext | undefined {
  return als.getStore();
}
