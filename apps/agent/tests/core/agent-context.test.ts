import { describe, expect, it } from 'vitest';
import { createAgentContext } from '../../src/core/agent-context.js';
import type { StepResult } from '../../src/core/types.js';

describe('AgentContext', () => {
  it('creates context with initial values', () => {
    const ctx = createAgentContext({
      runId: 'run-1',
      workflowName: 'test',
      params: { foo: 'bar' },
    });

    expect(ctx.runId).toBe('run-1');
    expect(ctx.workflowName).toBe('test');
    expect(ctx.params).toEqual({ foo: 'bar' });
    expect(ctx.results.size).toBe(0);
  });

  it('withStepResult returns new context (immutability)', () => {
    const ctx = createAgentContext({ runId: 'r1', workflowName: 'test' });

    const result: StepResult = {
      stepId: 'step-1',
      status: 'completed',
      output: { value: 42 },
      startedAt: new Date(),
      completedAt: new Date(),
      durationMs: 10,
    };

    const next = ctx.withStepResult('step-1', result);

    // Original is unchanged
    expect(ctx.results.size).toBe(0);
    // New context has the result
    expect(next.results.size).toBe(1);
    expect(next.results.get('step-1')).toBe(result);
  });

  it('getStepOutput returns output for completed steps', () => {
    const ctx = createAgentContext({ runId: 'r1', workflowName: 'test' });

    const result: StepResult = {
      stepId: 's1',
      status: 'completed',
      output: { answer: 42 },
      startedAt: new Date(),
    };

    const next = ctx.withStepResult('s1', result);
    expect(next.getStepOutput<{ answer: number }>('s1')).toEqual({ answer: 42 });
  });

  it('getStepOutput returns undefined for failed steps', () => {
    const ctx = createAgentContext({ runId: 'r1', workflowName: 'test' });

    const result: StepResult = {
      stepId: 's1',
      status: 'failed',
      error: 'boom',
      startedAt: new Date(),
    };

    const next = ctx.withStepResult('s1', result);
    expect(next.getStepOutput('s1')).toBeUndefined();
  });

  it('getStepOutput returns undefined for unknown steps', () => {
    const ctx = createAgentContext({ runId: 'r1', workflowName: 'test' });
    expect(ctx.getStepOutput('nonexistent')).toBeUndefined();
  });

  it('chains multiple withStepResult calls', () => {
    let ctx = createAgentContext({ runId: 'r1', workflowName: 'test' });

    ctx = ctx.withStepResult('s1', {
      stepId: 's1',
      status: 'completed',
      output: 'one',
      startedAt: new Date(),
    });

    ctx = ctx.withStepResult('s2', {
      stepId: 's2',
      status: 'completed',
      output: 'two',
      startedAt: new Date(),
    });

    expect(ctx.results.size).toBe(2);
    expect(ctx.getStepOutput('s1')).toBe('one');
    expect(ctx.getStepOutput('s2')).toBe('two');
  });
});
