/**
 * Unit tests for the inbox queue worker's tick logic.
 *
 * jobRepo and dispatchJob are mocked so we assert control flow — cap math,
 * stale reclaim + restart budget, per-queue isolation — without a database.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { JobRow } from '../../../src/cro/shared/db.js';

const repo = vi.hoisted(() => ({
  countRunningByTypes: vi.fn(),
  claimPending: vi.fn(),
  claimStaleRunning: vi.fn(),
  incrementRestart: vi.fn(),
  resetToPending: vi.fn(),
  fail: vi.fn(),
}));

const dispatch = vi.hoisted(() => ({ dispatchJob: vi.fn() }));

vi.mock('../../../src/cro/shared/db.js', () => ({ jobRepo: repo }));
vi.mock('../../../src/cro/queue/dispatch.js', () => ({ dispatchJob: dispatch.dispatchJob }));

import { JobQueueWorker } from '../../../src/cro/queue/job-queue.js';

function job(overrides: Partial<JobRow> = {}): JobRow {
  return {
    id: 'j',
    type: 'audit',
    parent_id: null,
    status: 'running',
    step: null,
    result: null,
    error: null,
    metadata: '{}',
    heartbeat_at: null,
    restart_count: 0,
    retry_count: 0,
    next_attempt_at: null,
    created_at: 't',
    updated_at: 't',
    ...overrides,
  };
}

const ANALYSIS = { name: 'analysis', types: ['audit', 'roadmap'], cap: 2 };

function makeWorker(queues = [ANALYSIS]) {
  return new JobQueueWorker({
    orchestrator: {} as never,
    db: {} as never,
    appUrl: 'http://x',
    queues,
    pollMs: 10_000,
    staleAfterSec: 120,
    maxRestarts: 2,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  repo.claimStaleRunning.mockResolvedValue([]);
  repo.countRunningByTypes.mockResolvedValue(0);
  repo.claimPending.mockResolvedValue([]);
  repo.incrementRestart.mockResolvedValue(1);
  repo.resetToPending.mockResolvedValue(undefined);
  repo.fail.mockResolvedValue(undefined);
  dispatch.dispatchJob.mockResolvedValue(true);
});

describe('pump — cap math', () => {
  it('claims up to (cap - running) and dispatches each claimed job', async () => {
    repo.countRunningByTypes.mockResolvedValue(1); // 1 running, cap 2 → 1 slot
    repo.claimPending.mockResolvedValue([job({ id: 'a' })]);

    await makeWorker().tick();

    expect(repo.claimPending).toHaveBeenCalledWith(expect.anything(), ['audit', 'roadmap'], 1);
    expect(dispatch.dispatchJob).toHaveBeenCalledTimes(1);
    expect(dispatch.dispatchJob.mock.calls[0]![1].id).toBe('a');
  });

  it('does not claim when the queue is already at capacity', async () => {
    repo.countRunningByTypes.mockResolvedValue(2); // == cap

    await makeWorker().tick();

    expect(repo.claimPending).not.toHaveBeenCalled();
    expect(dispatch.dispatchJob).not.toHaveBeenCalled();
  });

  it('pumps each queue independently with its own types and cap', async () => {
    repo.countRunningByTypes.mockResolvedValue(0);
    repo.claimPending.mockResolvedValue([]);
    const crawl = { name: 'crawl', types: ['crawl'], cap: 3 };

    await makeWorker([ANALYSIS, crawl]).tick();

    expect(repo.claimPending).toHaveBeenNthCalledWith(
      1,
      expect.anything(),
      ['audit', 'roadmap'],
      2,
    );
    expect(repo.claimPending).toHaveBeenNthCalledWith(2, expect.anything(), ['crawl'], 3);
  });
});

describe('reclaimStale — restart budget', () => {
  it('requeues a stalled job under budget (increment + reset to pending)', async () => {
    repo.claimStaleRunning.mockResolvedValue([job({ id: 's', restart_count: 0 })]);

    await makeWorker().tick();

    expect(repo.incrementRestart).toHaveBeenCalledWith(expect.anything(), 's');
    expect(repo.resetToPending).toHaveBeenCalledWith(
      expect.anything(),
      's',
      expect.stringContaining('attempt 1/2'),
    );
    expect(repo.fail).not.toHaveBeenCalled();
  });

  it('fails a stalled job that has exhausted the restart budget', async () => {
    repo.claimStaleRunning.mockResolvedValue([job({ id: 's', restart_count: 2 })]);

    await makeWorker().tick();

    expect(repo.fail).toHaveBeenCalledWith(
      expect.anything(),
      's',
      expect.stringContaining('restart budget'),
    );
    expect(repo.incrementRestart).not.toHaveBeenCalled();
    expect(repo.resetToPending).not.toHaveBeenCalled();
  });
});

describe('dispatch safety', () => {
  it('fails a job when its launcher throws, instead of leaving it running', async () => {
    repo.countRunningByTypes.mockResolvedValue(0);
    repo.claimPending.mockResolvedValueOnce([job({ id: 'boom' })]).mockResolvedValue([]);
    dispatch.dispatchJob.mockRejectedValue(new Error('kaboom'));

    await makeWorker().tick();

    expect(repo.fail).toHaveBeenCalledWith(
      expect.anything(),
      'boom',
      expect.stringContaining('kaboom'),
    );
  });
});

describe('re-entrancy guard', () => {
  it('skips an overlapping tick while one is already running', async () => {
    let release!: () => void;
    repo.claimStaleRunning.mockReturnValue(
      new Promise((r) => {
        release = () => r([]);
      }),
    );

    const w = makeWorker();
    const first = w.tick();
    await w.tick(); // should early-return without a second claimStaleRunning call

    expect(repo.claimStaleRunning).toHaveBeenCalledTimes(1);
    release();
    await first;
  });
});
