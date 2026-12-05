/**
 * Unit tests for the queue-worker helpers added to jobRepo.
 *
 * These exercise the SQL-shaping logic against a fake pg pool that records
 * queries and returns canned rows — no real Postgres. The atomic-claim
 * semantics (FOR UPDATE SKIP LOCKED) can't be asserted here; those are a
 * Postgres guarantee. What we assert is that the repo issues the right
 * statement with the right params and maps results correctly.
 */

import { describe, expect, it } from "vitest";
import { jobRepo, type Db, type JobRow } from "../../../src/cro/shared/db.js";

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

function fakeJob(overrides: Partial<JobRow> = {}): JobRow {
  return {
    id: "job-1",
    type: "audit",
    parent_id: null,
    status: "running",
    step: null,
    result: null,
    error: null,
    metadata: null,
    heartbeat_at: null,
    restart_count: 0,
    retry_count: 0,
    next_attempt_at: null,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

describe("jobRepo.countRunningByTypes", () => {
  it("returns the integer count and filters by type array", async () => {
    const { db, calls } = makeDb([{ n: 3 }]);
    const n = await jobRepo.countRunningByTypes(db, ["audit", "roadmap"]);
    expect(n).toBe(3);
    expect(calls[0]!.sql).toContain("status = 'running'");
    expect(calls[0]!.sql).toContain("type = ANY($1::text[])");
    expect(calls[0]!.params).toEqual([["audit", "roadmap"]]);
  });

  it("defaults to 0 when no row comes back", async () => {
    const { db } = makeDb([]);
    expect(await jobRepo.countRunningByTypes(db, ["crawl"])).toBe(0);
  });
});

describe("jobRepo.claimPending", () => {
  it("short-circuits without a query when the limit is non-positive", async () => {
    const { db, calls } = makeDb([fakeJob()]);
    expect(await jobRepo.claimPending(db, ["audit"], 0)).toEqual([]);
    expect(await jobRepo.claimPending(db, ["audit"], -1)).toEqual([]);
    expect(calls).toHaveLength(0);
  });

  it("claims up to `limit` pending rows and flips them to running", async () => {
    const claimed = [fakeJob({ id: "a" }), fakeJob({ id: "b" })];
    const { db, calls } = makeDb(claimed);
    const rows = await jobRepo.claimPending(db, ["audit", "roadmap"], 2);
    expect(rows.map((r) => r.id)).toEqual(["a", "b"]);
    const sql = calls[0]!.sql;
    expect(sql).toContain("SET status = 'running'");
    expect(sql).toContain("FOR UPDATE SKIP LOCKED");
    expect(sql).toContain("status = 'pending'");
    expect(calls[0]!.params).toEqual([["audit", "roadmap"], 2]);
  });

  it("only claims pending jobs whose backoff has elapsed", async () => {
    const { db, calls } = makeDb([]);
    await jobRepo.claimPending(db, ["audit"], 1);
    const sql = calls[0]!.sql;
    // A rescheduled retry (next_attempt_at in the future) must be skipped.
    expect(sql).toContain("next_attempt_at IS NULL OR next_attempt_at <= NOW()");
    expect(sql).toContain("ORDER BY next_attempt_at NULLS FIRST, created_at");
  });
});

describe("jobRepo.scheduleRetry", () => {
  it("reschedules to pending with a future next_attempt_at and bumps retry_count", async () => {
    const { db, calls } = makeDb([{ retry_count: 2 }]);
    const n = await jobRepo.scheduleRetry(db, "job-1", 180, "429 overloaded");
    expect(n).toBe(2);
    const sql = calls[0]!.sql;
    expect(sql).toContain("status = 'pending'");
    expect(sql).toContain("retry_count = retry_count + 1");
    expect(sql).toContain("next_attempt_at = NOW() + make_interval(secs => $3)");
    expect(calls[0]!.params[0]).toBe("job-1");
    expect(calls[0]!.params[1]).toBe("429 overloaded");
    expect(calls[0]!.params[2]).toBe(180);
  });
});

describe("jobRepo.claimStaleRunning", () => {
  it("targets only running rows with a stale heartbeat", async () => {
    const { db, calls } = makeDb([fakeJob({ restart_count: 1 })]);
    const rows = await jobRepo.claimStaleRunning(db, 120);
    expect(rows).toHaveLength(1);
    const sql = calls[0]!.sql;
    expect(sql).toContain("status = 'running'");
    expect(sql).toContain("heartbeat_at < NOW() - make_interval(secs => $1)");
    expect(sql).toContain("FOR UPDATE SKIP LOCKED");
    expect(calls[0]!.params).toEqual([120]);
  });
});

describe("jobRepo.resetToPending", () => {
  it("moves a row back to pending and clears the heartbeat", async () => {
    const { db, calls } = makeDb([]);
    await jobRepo.resetToPending(db, "job-1", "requeued after stall");
    const sql = calls[0]!.sql;
    expect(sql).toContain("status = 'pending'");
    expect(sql).toContain("heartbeat_at = NULL");
    expect(calls[0]!.params).toEqual(["job-1", "requeued after stall"]);
  });
});

describe("jobRepo.requeueForRetry", () => {
  it("resets a terminal job with a fresh restart budget and clears error/result", async () => {
    const { db, calls } = makeDb([fakeJob({ status: "pending" })]);
    const row = await jobRepo.requeueForRetry(db, "job-1");
    expect(row?.status).toBe("pending");
    const sql = calls[0]!.sql;
    expect(sql).toContain("status = 'pending'");
    expect(sql).toContain("error = NULL");
    expect(sql).toContain("result = NULL");
    expect(sql).toContain("restart_count = 0");
    expect(calls[0]!.params).toEqual(["job-1"]);
  });

  it("returns null when the job does not exist", async () => {
    const { db } = makeDb([]);
    expect(await jobRepo.requeueForRetry(db, "missing")).toBeNull();
  });
});
