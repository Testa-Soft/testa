import type { AgentContext, StepResult } from "./types.js";

/**
 * Immutable implementation of AgentContext.
 * Every mutation returns a new instance — the original is never modified.
 */
export function createAgentContext(init: {
  readonly runId: string;
  readonly workflowName: string;
  readonly params?: Readonly<Record<string, unknown>>;
}): AgentContext {
  return buildContext(
    init.runId,
    init.workflowName,
    new Map(),
    init.params ?? {},
  );
}

function buildContext(
  runId: string,
  workflowName: string,
  results: ReadonlyMap<string, StepResult>,
  params: Readonly<Record<string, unknown>>,
): AgentContext {
  return {
    runId,
    workflowName,
    results,
    params,

    withStepResult(stepId: string, result: StepResult): AgentContext {
      const next = new Map(results);
      next.set(stepId, result);
      return buildContext(runId, workflowName, next, params);
    },

    getStepOutput<T = unknown>(stepId: string): T | undefined {
      const result = results.get(stepId);
      if (!result || result.status !== "completed") return undefined;
      return result.output as T | undefined;
    },
  };
}
