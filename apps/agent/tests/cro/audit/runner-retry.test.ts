/**
 * Unit tests for settleFailedJob — the retry-vs-terminal decision that turns a
 * transient LLM failure into a backoff-rescheduled job (up to the budget) and
 * everything else into a terminal failure.
 *
 * Defaults: RETRY.maxAttempts = 3 (JOB_RETRY_MAX_ATTEMPTS).
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { LlmUnavailableError } from '../../../src/core/errors.js';

const repo = vi.hoisted(() => ({
  getById: vi.fn(),
  scheduleRetry: vi.fn(),
  fail: vi.fn(),
}));
vi.mock('../../../src/cro/shared/db.js', () => ({ jobRepo: repo }));

import { settleFailedJob } from '../../../src/cro/audit/runner.js';

const db = {} as never;

beforeEach(() => {
  vi.clearAllMocks();
  repo.getById.mockResolvedValue({ retry_count: 0 });
  repo.scheduleRetry.mockResolvedValue(1);
  repo.fail.mockResolvedValue(undefined);
});

describe('settleFailedJob', () => {
  it('schedules a backoff retry for a transient LLM failure under budget', async () => {
    repo.getById.mockResolvedValue({ retry_count: 0 });
    await settleFailedJob(
      db,
      'job-1',
      new LlmUnavailableError('llm down', 4),
      'CRO_AUDIT_ANALYSIS_FAILED',
      {
        job_id: 'job-1',
      },
    );
    expect(repo.scheduleRetry).toHaveBeenCalledOnce();
    const [, id, delaySec] = repo.scheduleRetry.mock.calls[0]!;
    expect(id).toBe('job-1');
    expect(delaySec).toBeGreaterThan(0); // first backoff (~60s ± jitter)
    expect(repo.fail).not.toHaveBeenCalled();
  });

  it('fails terminally once the retry budget is exhausted', async () => {
    repo.getById.mockResolvedValue({ retry_count: 3 }); // == maxAttempts
    await settleFailedJob(
      db,
      'job-1',
      new LlmUnavailableError('still down', 4),
      'CRO_AUDIT_ANALYSIS_FAILED',
      {
        job_id: 'job-1',
      },
    );
    expect(repo.scheduleRetry).not.toHaveBeenCalled();
    expect(repo.fail).toHaveBeenCalledWith(db, 'job-1', 'still down');
  });

  it('fails terminally (no retry) for a deterministic error', async () => {
    await settleFailedJob(
      db,
      'rm-1',
      new Error('Audit/analysis not found'),
      'CRO_AUDIT_ROADMAP_FAILED',
      {
        roadmap_id: 'rm-1',
      },
    );
    expect(repo.scheduleRetry).not.toHaveBeenCalled();
    expect(repo.getById).not.toHaveBeenCalled(); // short-circuits before reading retry_count
    expect(repo.fail).toHaveBeenCalledWith(db, 'rm-1', 'Audit/analysis not found');
  });

  it('grows the backoff with prior retries (attempt 2 waits longer than attempt 1)', async () => {
    repo.getById.mockResolvedValueOnce({ retry_count: 0 });
    await settleFailedJob(db, 'j', new LlmUnavailableError('x', 1), 'CRO_AUDIT_ANALYSIS_FAILED', {
      job_id: 'j',
    });
    const first = repo.scheduleRetry.mock.calls[0]![2] as number;

    repo.getById.mockResolvedValueOnce({ retry_count: 1 });
    await settleFailedJob(db, 'j', new LlmUnavailableError('x', 1), 'CRO_AUDIT_ANALYSIS_FAILED', {
      job_id: 'j',
    });
    const second = repo.scheduleRetry.mock.calls[1]![2] as number;

    // base 60 vs 180 — even with ±15% jitter these bands never overlap.
    expect(second).toBeGreaterThan(first);
  });
});
