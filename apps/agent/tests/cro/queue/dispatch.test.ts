/**
 * Unit tests for dispatchJob — payload parsing + routing to the launchers.
 * The runner launchers and jobRepo.fail are mocked.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { JobRow } from '../../../src/cro/shared/db.js';

const runner = vi.hoisted(() => ({ startAudit: vi.fn(), startRoadmap: vi.fn() }));
const repo = vi.hoisted(() => ({ fail: vi.fn() }));

vi.mock('../../../src/cro/audit/runner.js', () => runner);
vi.mock('../../../src/cro/shared/db.js', () => ({ jobRepo: repo }));

import { dispatchJob } from '../../../src/cro/queue/dispatch.js';

const deps = { orchestrator: {} as never, db: {} as never, appUrl: 'http://x' };

function job(overrides: Partial<JobRow> = {}): JobRow {
  return {
    id: 'j',
    type: 'audit',
    parent_id: null,
    status: 'running',
    step: null,
    result: null,
    error: null,
    metadata: null,
    heartbeat_at: null,
    restart_count: 0,
    retry_count: 0,
    next_attempt_at: null,
    created_at: 't',
    updated_at: 't',
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  repo.fail.mockResolvedValue(undefined);
});

describe('dispatchJob', () => {
  it('starts an audit for a valid audit payload', async () => {
    const meta = JSON.stringify({ startUrl: 'https://x.com' });
    const ok = await dispatchJob(deps, job({ type: 'audit', metadata: meta }));
    expect(ok).toBe(true);
    expect(runner.startAudit).toHaveBeenCalledOnce();
    // startAudit(orchestrator, db, appUrl, auditId, request)
    expect(runner.startAudit.mock.calls[0]![3]).toBe('j');
    expect(runner.startAudit.mock.calls[0]![4].startUrl).toContain('x.com');
    expect(repo.fail).not.toHaveBeenCalled();
  });

  it('starts a roadmap for a valid roadmap payload', async () => {
    const meta = JSON.stringify({ auditId: 'a', analysisId: 'an', likedSlugs: ['s1'] });
    const ok = await dispatchJob(deps, job({ id: 'r', type: 'roadmap', metadata: meta }));
    expect(ok).toBe(true);
    expect(runner.startRoadmap).toHaveBeenCalledOnce();
    expect(runner.startRoadmap.mock.calls[0]![4].likedSlugs).toEqual(['s1']);
  });

  it('fails a job with no metadata', async () => {
    const ok = await dispatchJob(deps, job({ metadata: null }));
    expect(ok).toBe(false);
    expect(repo.fail).toHaveBeenCalledWith(
      expect.anything(),
      'j',
      expect.stringContaining('no persisted request'),
    );
    expect(runner.startAudit).not.toHaveBeenCalled();
  });

  it('fails a job with non-JSON metadata', async () => {
    const ok = await dispatchJob(deps, job({ metadata: '{not json' }));
    expect(ok).toBe(false);
    expect(repo.fail).toHaveBeenCalledWith(
      expect.anything(),
      'j',
      expect.stringContaining('invalid persisted metadata'),
    );
  });

  it('fails an audit job whose payload is schema-invalid', async () => {
    const meta = JSON.stringify({ notStartUrl: true });
    const ok = await dispatchJob(deps, job({ type: 'audit', metadata: meta }));
    expect(ok).toBe(false);
    expect(repo.fail).toHaveBeenCalledWith(
      expect.anything(),
      'j',
      expect.stringContaining('audit request is invalid'),
    );
    expect(runner.startAudit).not.toHaveBeenCalled();
  });

  it('fails a job of an unknown type', async () => {
    const ok = await dispatchJob(deps, job({ type: 'mystery', metadata: '{}' }));
    expect(ok).toBe(false);
    expect(repo.fail).toHaveBeenCalledWith(
      expect.anything(),
      'j',
      expect.stringContaining('unknown job type "mystery"'),
    );
  });
});
