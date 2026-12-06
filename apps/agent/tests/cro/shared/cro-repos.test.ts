/**
 * Unit tests for the small async Postgres repos (feedback, analyses,
 * roadmaps) against a fake pg pool. No real database.
 *
 * Replaces the sqlite-era `observation-repo.test.ts`: that file tested an
 * `observationRepo` that no longer exists in `src/cro/shared/db.ts` (visual
 * observations are now held in audit state and stored inside the analysis
 * row), so there was nothing to rewrite it against. These repos had no
 * coverage, so they take its place.
 */

import { describe, expect, it } from 'vitest';
import { type Db, analysisRepo, feedbackRepo, roadmapRepo } from '../../../src/cro/shared/db.js';

interface Call {
  readonly sql: string;
  readonly params: unknown[];
}

function makeDb(rows: unknown[] = []): { db: Db; calls: Call[] } {
  const calls: Call[] = [];
  const db = {
    async query(sql: string, params: unknown[] = []) {
      calls.push({ sql, params });
      return { rows, rowCount: rows.length };
    },
  } as unknown as Db;
  return { db, calls };
}

describe('analysisRepo', () => {
  it('save inserts id and data with parameters', async () => {
    const { db, calls } = makeDb();
    await analysisRepo.save(db, 'ana_1', '{"a":1}');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.sql).toMatch(/INSERT INTO analyses/);
    expect(calls[0]?.params).toEqual(['ana_1', '{"a":1}']);
  });

  it('update overwrites data for the id', async () => {
    const { db, calls } = makeDb();
    await analysisRepo.update(db, 'ana_1', '{"a":2}');
    expect(calls[0]?.sql).toMatch(/UPDATE analyses SET data/);
    expect(calls[0]?.params).toEqual(['{"a":2}', 'ana_1']);
  });

  it('getById returns the stored data string', async () => {
    const { db } = makeDb([{ data: '{"a":1}' }]);
    expect(await analysisRepo.getById(db, 'ana_1')).toBe('{"a":1}');
  });

  it('getById returns null when the row is missing', async () => {
    const { db } = makeDb([]);
    expect(await analysisRepo.getById(db, 'nope')).toBeNull();
  });
});

describe('roadmapRepo', () => {
  it('save inserts id and data with parameters', async () => {
    const { db, calls } = makeDb();
    await roadmapRepo.save(db, 'rm_1', '{"r":1}');
    expect(calls[0]?.sql).toMatch(/INSERT INTO roadmaps/);
    expect(calls[0]?.params).toEqual(['rm_1', '{"r":1}']);
  });

  it('getById returns data, or null when missing', async () => {
    expect(await roadmapRepo.getById(makeDb([{ data: 'x' }]).db, 'rm_1')).toBe('x');
    expect(await roadmapRepo.getById(makeDb([]).db, 'rm_2')).toBeNull();
  });
});

describe('feedbackRepo', () => {
  it('insert passes test name, hypothesis and vote as parameters', async () => {
    const { db, calls } = makeDb();
    await feedbackRepo.insert(db, 'Test A', 'Because B', 1);
    expect(calls[0]?.sql).toMatch(/INSERT INTO feedback/);
    expect(calls[0]?.params).toEqual(['Test A', 'Because B', 1]);
  });

  it('getLikedRecent filters on vote = 1 and applies the limit', async () => {
    const rows = [{ test_name: 'A', hypothesis: 'h' }];
    const { db, calls } = makeDb(rows);
    const out = await feedbackRepo.getLikedRecent(db, 5);
    expect(out).toEqual(rows);
    expect(calls[0]?.sql).toMatch(/vote = 1/);
    expect(calls[0]?.params).toEqual([5]);
  });
});
