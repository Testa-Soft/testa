import { describe, expect, it } from 'vitest';
import { createCroDatabase, observationRepo } from '../../../src/cro/shared/db.js';

function makeInMemoryDb() {
  // better-sqlite3 supports `:memory:` for ephemeral test DBs.
  return createCroDatabase(':memory:');
}

describe('observationRepo', () => {
  it('upserts a recorded observation and reads it back', () => {
    const db = makeInMemoryDb();
    observationRepo.upsertRecorded(db, 'aud_test', 'https://x.com/', '{"a":1}');

    const rows = observationRepo.listByAnalysis(db, 'aud_test');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.page_url).toBe('https://x.com/');
    expect(rows[0]?.status).toBe('recorded');
    expect(rows[0]?.data).toBe('{"a":1}');
  });

  it("upsert is idempotent — repeated URL replaces, doesn't duplicate", () => {
    const db = makeInMemoryDb();
    observationRepo.upsertRecorded(db, 'aud_test', 'https://x.com/', '{"a":1}');
    observationRepo.upsertRecorded(db, 'aud_test', 'https://x.com/', '{"a":2}');

    const rows = observationRepo.listByAnalysis(db, 'aud_test');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.data).toBe('{"a":2}');
  });

  it("upsertFailed records null data and 'failed' status", () => {
    const db = makeInMemoryDb();
    observationRepo.upsertFailed(db, 'aud_test', 'https://x.com/dead');

    const rows = observationRepo.listByAnalysis(db, 'aud_test');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe('failed');
    expect(rows[0]?.data).toBeNull();
  });

  it('upsertFailed after upsertRecorded flips status to failed', () => {
    const db = makeInMemoryDb();
    observationRepo.upsertRecorded(db, 'aud_test', 'https://x.com/', '{"a":1}');
    observationRepo.upsertFailed(db, 'aud_test', 'https://x.com/');

    const rows = observationRepo.listByAnalysis(db, 'aud_test');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe('failed');
  });

  it('countByStatus separates recorded and failed', () => {
    const db = makeInMemoryDb();
    observationRepo.upsertRecorded(db, 'aud_a', 'https://x.com/1', '{}');
    observationRepo.upsertRecorded(db, 'aud_a', 'https://x.com/2', '{}');
    observationRepo.upsertFailed(db, 'aud_a', 'https://x.com/3');
    observationRepo.upsertRecorded(db, 'aud_b', 'https://y.com/', '{}');

    expect(observationRepo.countByStatus(db, 'aud_a')).toEqual({
      recorded: 2,
      failed: 1,
    });
    expect(observationRepo.countByStatus(db, 'aud_b')).toEqual({
      recorded: 1,
      failed: 0,
    });
    expect(observationRepo.countByStatus(db, 'aud_unknown')).toEqual({
      recorded: 0,
      failed: 0,
    });
  });

  it('listByAnalysis is scoped — returns only matching analysisId', () => {
    const db = makeInMemoryDb();
    observationRepo.upsertRecorded(db, 'aud_a', 'https://x.com/', '{}');
    observationRepo.upsertRecorded(db, 'aud_b', 'https://y.com/', '{}');

    expect(observationRepo.listByAnalysis(db, 'aud_a')).toHaveLength(1);
    expect(observationRepo.listByAnalysis(db, 'aud_b')).toHaveLength(1);
    expect(observationRepo.listByAnalysis(db, 'aud_c')).toHaveLength(0);
  });
});
