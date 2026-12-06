import type { z } from 'zod';

// ─── Step Result ───

export type StepStatus = 'pending' | 'running' | 'completed' | 'failed' | 'skipped';

export interface StepResult<T = unknown> {
  readonly stepId: string;
  readonly status: StepStatus;
  readonly output?: T;
  readonly error?: string;
  readonly startedAt: Date;
  readonly completedAt?: Date;
  readonly durationMs?: number;
}

// ─── Workflow Step ───

export interface WorkflowStep<TInput = unknown, TOutput = unknown> {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly dependencies: readonly string[];
  readonly inputSchema: z.ZodType<TInput>;
  readonly outputSchema: z.ZodType<TOutput>;
  readonly continueOnFailure?: boolean;
  readonly retries?: number;
  execute(input: TInput, context: AgentContext): Promise<TOutput>;
}

// ─── Workflow ───

export interface Workflow {
  readonly name: string;
  readonly description: string;
  readonly steps: ReadonlyMap<string, WorkflowStep>;
  readonly layers: readonly (readonly string[])[];
  readonly inputSchema: z.ZodType;
}

// ─── Agent Context ───

export interface AgentContext {
  readonly runId: string;
  readonly workflowName: string;
  readonly results: ReadonlyMap<string, StepResult>;
  readonly params: Readonly<Record<string, unknown>>;
  withStepResult(stepId: string, result: StepResult): AgentContext;
  getStepOutput<T = unknown>(stepId: string): T | undefined;
}

// ─── Workflow Run ───

export type WorkflowRunStatus = 'pending' | 'running' | 'completed' | 'failed';

export interface WorkflowRun {
  readonly runId: string;
  readonly workflowName: string;
  readonly status: WorkflowRunStatus;
  readonly results: ReadonlyMap<string, StepResult>;
  readonly startedAt: Date;
  readonly completedAt?: Date;
  readonly durationMs?: number;
  readonly error?: string;
}

// ─── Engine Options ───

export interface EngineOptions {
  readonly maxConcurrency?: number;
  readonly defaultRetries?: number;
  readonly onStepStart?: (stepId: string, context: AgentContext) => void;
  readonly onStepComplete?: (stepId: string, result: StepResult) => void;
}
