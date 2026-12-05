import type {
  AgentContext,
  EngineOptions,
  StepResult,
  Workflow,
  WorkflowRun,
  WorkflowStep,
} from "./types.js";
import { createAgentContext } from "./agent-context.js";
import { StepError, ValidationError } from "./errors.js";

const DEFAULT_MAX_CONCURRENCY = 10;
const DEFAULT_RETRIES = 0;

export class WorkflowEngine {
  private readonly options: Required<
    Pick<EngineOptions, "maxConcurrency" | "defaultRetries">
  > & Pick<EngineOptions, "onStepStart" | "onStepComplete">;

  constructor(options: EngineOptions = {}) {
    this.options = {
      maxConcurrency: options.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY,
      defaultRetries: options.defaultRetries ?? DEFAULT_RETRIES,
      onStepStart: options.onStepStart,
      onStepComplete: options.onStepComplete,
    };
  }

  async run(
    workflow: Workflow,
    params: Record<string, unknown>,
  ): Promise<WorkflowRun> {
    const runId = crypto.randomUUID();
    const startedAt = new Date();

    // Validate input params
    const parseResult = workflow.inputSchema.safeParse(params);
    if (!parseResult.success) {
      throw new ValidationError(
        `Invalid workflow input: ${parseResult.error.message}`,
      );
    }

    let context: AgentContext = createAgentContext({
      runId,
      workflowName: workflow.name,
      params: parseResult.data as Record<string, unknown>,
    });

    let workflowError: string | undefined;

    for (const layer of workflow.layers) {
      const layerResults = await this.executeLayer(
        workflow,
        layer,
        context,
      );

      // Accumulate results into context
      for (const result of layerResults) {
        context = context.withStepResult(result.stepId, result);
      }

      // Check for failures that should halt execution
      const fatalFailures = layerResults.filter((r) => {
        if (r.status !== "failed") return false;
        const step = workflow.steps.get(r.stepId);
        return !step?.continueOnFailure;
      });

      if (fatalFailures.length > 0) {
        workflowError = fatalFailures
          .map((f) => `${f.stepId}: ${f.error}`)
          .join("; ");
        break;
      }
    }

    const completedAt = new Date();

    return {
      runId,
      workflowName: workflow.name,
      status: workflowError ? "failed" : "completed",
      results: context.results,
      startedAt,
      completedAt,
      durationMs: completedAt.getTime() - startedAt.getTime(),
      error: workflowError,
    };
  }

  private async executeLayer(
    workflow: Workflow,
    layer: readonly string[],
    context: AgentContext,
  ): Promise<StepResult[]> {
    // Skip steps whose dependencies failed (unless continueOnFailure)
    const stepsToRun = layer.filter((stepId) => {
      const step = workflow.steps.get(stepId)!;
      return this.areDependenciesMet(step, context);
    });

    const skipped = layer
      .filter((id) => !stepsToRun.includes(id))
      .map((stepId): StepResult => ({
        stepId,
        status: "skipped",
        error: "Dependency failed",
        startedAt: new Date(),
        completedAt: new Date(),
        durationMs: 0,
      }));

    // Run steps with bounded concurrency
    const results = await this.runWithConcurrency(
      stepsToRun.map((stepId) => workflow.steps.get(stepId)!),
      context,
    );

    return [...results, ...skipped];
  }

  private areDependenciesMet(
    step: WorkflowStep,
    context: AgentContext,
  ): boolean {
    for (const depId of step.dependencies) {
      const depResult = context.results.get(depId);
      if (!depResult) return false;
      if (depResult.status === "failed") {
        const depStep = context.results.get(depId);
        if (depStep?.status === "failed") return false;
      }
    }
    return true;
  }

  private async runWithConcurrency(
    steps: WorkflowStep[],
    context: AgentContext,
  ): Promise<StepResult[]> {
    const results: StepResult[] = [];
    const executing = new Set<Promise<void>>();

    for (const step of steps) {
      const task = this.executeStep(step, context).then((result) => {
        results.push(result);
      });

      executing.add(task);
      task.finally(() => executing.delete(task));

      if (executing.size >= this.options.maxConcurrency) {
        await Promise.race(executing);
      }
    }

    await Promise.all(executing);
    return results;
  }

  private async executeStep(
    step: WorkflowStep,
    context: AgentContext,
  ): Promise<StepResult> {
    const startedAt = new Date();
    this.options.onStepStart?.(step.id, context);

    // Gather dependency outputs as input
    const input = this.gatherStepInput(step, context);
    const maxRetries = step.retries ?? this.options.defaultRetries;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        const output = await step.execute(input, context);

        const result: StepResult = {
          stepId: step.id,
          status: "completed",
          output,
          startedAt,
          completedAt: new Date(),
          durationMs: Date.now() - startedAt.getTime(),
        };

        this.options.onStepComplete?.(step.id, result);
        return result;
      } catch (err) {
        if (attempt === maxRetries) {
          const error =
            err instanceof Error ? err.message : String(err);

          const result: StepResult = {
            stepId: step.id,
            status: "failed",
            error,
            startedAt,
            completedAt: new Date(),
            durationMs: Date.now() - startedAt.getTime(),
          };

          this.options.onStepComplete?.(step.id, result);
          return result;
        }
        // Retry — loop continues
      }
    }

    // Unreachable, but TypeScript needs this
    throw new StepError(step.id, "Unexpected execution path");
  }

  private gatherStepInput(
    step: WorkflowStep,
    context: AgentContext,
  ): unknown {
    if (step.dependencies.length === 0) {
      return context.params;
    }

    // Merge all dependency outputs into a single input object
    const merged: Record<string, unknown> = {};
    for (const depId of step.dependencies) {
      merged[depId] = context.getStepOutput(depId);
    }
    return merged;
  }
}
