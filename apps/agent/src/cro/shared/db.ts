/**
 * CRO Postgres database — async repos backed by pg.Pool.
 *
 * Five tables: feedback, analyses, roadmaps, jobs, tasks.
 * TTL cleanup runs on startup and hourly; retention is configurable via
 * `CRO_RETENTION_HOURS` (default 30 days). See `cleanupExpiredRecords`.
 *
 * Migrations run automatically on first connection (idempotent).
 * Every repo method awaits `migrationsReady` so the first call after boot
 * blocks until the schema exists; subsequent calls are no-ops.
 */

import { Pool, types } from "pg";
import type { TaskRow, TaskStatus } from "./types.js";
import { CRO } from "../../config.js";

// Return Postgres TIMESTAMP / TIMESTAMPTZ as strings (matches the previous
// SQLite shape: routes serialize these directly into JSON responses).
types.setTypeParser(1114, (v) => v); // TIMESTAMP
types.setTypeParser(1184, (v) => v); // TIMESTAMPTZ

export type Db = Pool;

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS feedback (
  id SERIAL PRIMARY KEY,
  test_name TEXT,
  hypothesis TEXT,
  vote INTEGER,
  timestamp TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS roadmaps (
  id TEXT PRIMARY KEY,
  data TEXT,
  created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS analyses (
  id TEXT PRIMARY KEY,
  data TEXT,
  created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  parent_id TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  step TEXT,
  result TEXT,
  error TEXT,
  metadata TEXT,
  heartbeat_at TIMESTAMPTZ,
  restart_count INTEGER NOT NULL DEFAULT 0,
  retry_count INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
);

-- Idempotent guards for installs that pre-date the heartbeat / restart_count
-- columns. New installs hit the CREATE TABLE branch above; the ALTERs are
-- no-ops there.
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS heartbeat_at TIMESTAMPTZ;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS restart_count INTEGER NOT NULL DEFAULT 0;
-- Failure backoff-retry bookkeeping (distinct from restart_count, which counts
-- crash reclaims). retry_count = transient-failure retries taken;
-- next_attempt_at gates when a rescheduled pending job becomes claimable.
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS retry_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS next_attempt_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL,
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  started_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  error TEXT,
  metadata TEXT,
  heartbeat_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
);

ALTER TABLE tasks ADD COLUMN IF NOT EXISTS heartbeat_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_tasks_job_id ON tasks(job_id);

-- Partial index used by the startup recovery sweep to find live-but-stale jobs.
CREATE INDEX IF NOT EXISTS idx_jobs_status_heartbeat
  ON jobs (status, heartbeat_at)
  WHERE status IN ('pending', 'running');

-- ── Console / debug-layer tables ─────────────────────────────────────────────
-- Additive only. Existing pipeline does not depend on these. They are written
-- by withLlmCall (when an auditId is present) and by the prompt registry's
-- override store. Read by the operator console.

CREATE TABLE IF NOT EXISTS llm_call_log (
  id TEXT PRIMARY KEY,
  audit_id TEXT,
  job_id TEXT,
  task_name TEXT,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  op TEXT NOT NULL,
  prompt_name TEXT,
  input TEXT,
  output TEXT,
  outcome TEXT NOT NULL,
  error TEXT,
  duration_ms INTEGER NOT NULL,
  input_tokens INTEGER,
  output_tokens INTEGER,
  started_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_llm_call_log_audit_id
  ON llm_call_log(audit_id, started_at)
  WHERE audit_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_llm_call_log_started_at
  ON llm_call_log(started_at DESC);

CREATE TABLE IF NOT EXISTS prompt_overrides (
  name TEXT PRIMARY KEY,
  content TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_by TEXT
);

CREATE TABLE IF NOT EXISTS prompt_presets (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  description TEXT,
  overrides TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  created_by TEXT
);
`;

let migrationsReady: Promise<void> | null = null;

async function runMigrations(pool: Pool): Promise<void> {
  await pool.query(SCHEMA_SQL);
}

async function ensureReady(): Promise<void> {
  if (migrationsReady) await migrationsReady;
}

/**
 * Build the Postgres connection pool. The optional `_dbPath` parameter is
 * kept for backwards compatibility with existing call sites (it was the
 * SQLite file path); it is now ignored. Connection comes from `DATABASE_URL`.
 */
export function createCroDatabase(_dbPath?: string): Db {
  const connectionString = process.env["DATABASE_URL"];
  if (!connectionString) {
    throw new Error("DATABASE_URL is not set — required for the CRO Postgres database");
  }

  // Neon (and most managed Postgres providers) require TLS. Local Postgres
  // — the dev/test setup — typically rejects it. Honor `?sslmode=disable`
  // in the connection string so colleagues can run a plain `docker run
  // postgres` without patching code.
  const sslDisabled = /[?&]sslmode=disable\b/.test(connectionString);
  const pool = new Pool({
    connectionString,
    ssl: sslDisabled ? false : { rejectUnauthorized: false },
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
  });

  // Surface pool-level errors instead of crashing the process.
  pool.on("error", (err) => {
    console.error("[cro-db] pool error:", err.message);
  });

  // Kick off migrations once. All repo methods await this before their first query.
  migrationsReady = runMigrations(pool).catch((err) => {
    console.error("[cro-db] migrations failed:", err);
    throw err;
  });

  return pool;
}

// ── Cleanup ──

export async function cleanupExpiredRecords(db: Db): Promise<void> {
  try {
    await ensureReady();
    // Retention is configurable (CRO_RETENTION_HOURS, default 30 days) so an
    // audit's test ideas aren't deleted before the user generates a roadmap.
    // Parameterized via make_interval — never interpolate the value into SQL.
    const h = CRO.retentionHours;
    const cutoff = "NOW() - make_interval(hours => $1::int)";
    const r1 = await db.query(`DELETE FROM analyses WHERE created_at < ${cutoff}`, [h]);
    const r2 = await db.query(`DELETE FROM roadmaps WHERE created_at < ${cutoff}`, [h]);
    const r3 = await db.query(`DELETE FROM feedback WHERE timestamp < ${cutoff}`, [h]);
    const r4 = await db.query(`DELETE FROM jobs WHERE created_at < ${cutoff}`, [h]);
    const r5 = await db.query(`DELETE FROM tasks WHERE created_at < ${cutoff}`, [h]);
    const total =
      (r1.rowCount ?? 0) + (r2.rowCount ?? 0) + (r3.rowCount ?? 0) + (r4.rowCount ?? 0) + (r5.rowCount ?? 0);
    if (total > 0) {
      console.log(
        `TTL cleanup: removed ${r1.rowCount ?? 0} analyses, ${r2.rowCount ?? 0} roadmaps, ${r3.rowCount ?? 0} feedback, ${r4.rowCount ?? 0} jobs, ${r5.rowCount ?? 0} tasks`,
      );
    }
  } catch (err) {
    console.error("TTL cleanup error:", err);
  }
}

export function startCleanupInterval(db: Db): ReturnType<typeof setInterval> {
  cleanupExpiredRecords(db).catch((err) => console.error("TTL cleanup error:", err));
  return setInterval(() => {
    cleanupExpiredRecords(db).catch((err) => console.error("TTL cleanup error:", err));
  }, 60 * 60 * 1000);
}

// ── Feedback repo ──

export const feedbackRepo = {
  async insert(db: Db, testName: string, hypothesis: string, vote: number): Promise<void> {
    await ensureReady();
    await db.query("INSERT INTO feedback (test_name, hypothesis, vote) VALUES ($1, $2, $3)", [
      testName,
      hypothesis,
      vote,
    ]);
  },

  async listAll(db: Db): Promise<unknown[]> {
    await ensureReady();
    const r = await db.query("SELECT * FROM feedback ORDER BY timestamp DESC");
    return r.rows;
  },

  async getLikedRecent(
    db: Db,
    limit = 10,
  ): Promise<{ test_name: string; hypothesis: string }[]> {
    await ensureReady();
    const r = await db.query<{ test_name: string; hypothesis: string }>(
      "SELECT test_name, hypothesis FROM feedback WHERE vote = 1 ORDER BY timestamp DESC LIMIT $1",
      [limit],
    );
    return r.rows;
  },
};

// ── Analysis repo ──

export const analysisRepo = {
  async save(db: Db, id: string, data: string): Promise<void> {
    await ensureReady();
    await db.query("INSERT INTO analyses (id, data) VALUES ($1, $2)", [id, data]);
  },

  async update(db: Db, id: string, data: string): Promise<void> {
    await ensureReady();
    await db.query("UPDATE analyses SET data = $1 WHERE id = $2", [data, id]);
  },

  async getById(db: Db, id: string): Promise<string | null> {
    await ensureReady();
    const r = await db.query<{ data: string }>("SELECT data FROM analyses WHERE id = $1", [id]);
    return r.rows[0]?.data ?? null;
  },
};

// ── Roadmap repo ──

export const roadmapRepo = {
  async save(db: Db, id: string, data: string): Promise<void> {
    await ensureReady();
    await db.query("INSERT INTO roadmaps (id, data) VALUES ($1, $2)", [id, data]);
  },

  async getById(db: Db, id: string): Promise<string | null> {
    await ensureReady();
    const r = await db.query<{ data: string }>("SELECT data FROM roadmaps WHERE id = $1", [id]);
    return r.rows[0]?.data ?? null;
  },
};

// ── Job repo ──

export interface JobRow {
  readonly id: string;
  readonly type: string;
  readonly parent_id: string | null;
  readonly status: string;
  readonly step: string | null;
  readonly result: string | null;
  readonly error: string | null;
  readonly metadata: string | null;
  readonly heartbeat_at: string | null;
  readonly restart_count: number;
  readonly retry_count: number;
  readonly next_attempt_at: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

export const jobRepo = {
  async create(
    db: Db,
    id: string,
    type: string,
    metadata?: Record<string, unknown>,
    parentId?: string,
  ): Promise<void> {
    await ensureReady();
    await db.query(
      "INSERT INTO jobs (id, type, parent_id, status, metadata) VALUES ($1, $2, $3, 'pending', $4)",
      [id, type, parentId ?? null, metadata ? JSON.stringify(metadata) : null],
    );
  },

  async updateStatus(db: Db, id: string, status: string, step?: string): Promise<void> {
    await ensureReady();
    await db.query(
      "UPDATE jobs SET status = $1, step = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $3",
      [status, step ?? null, id],
    );
  },

  async complete(db: Db, id: string, result: unknown): Promise<void> {
    await ensureReady();
    await db.query(
      "UPDATE jobs SET status = 'complete', result = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2",
      [JSON.stringify(result), id],
    );
  },

  async fail(db: Db, id: string, error: string): Promise<void> {
    await ensureReady();
    await db.query(
      "UPDATE jobs SET status = 'failed', error = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2",
      [error, id],
    );
  },

  async updateMetadata(
    db: Db,
    id: string,
    metadata: Record<string, unknown>,
  ): Promise<void> {
    await ensureReady();
    await db.query(
      "UPDATE jobs SET metadata = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2",
      [JSON.stringify(metadata), id],
    );
  },

  async getById(db: Db, id: string): Promise<JobRow | null> {
    await ensureReady();
    const r = await db.query<JobRow>("SELECT * FROM jobs WHERE id = $1", [id]);
    return r.rows[0] ?? null;
  },

  async getByParentId(db: Db, parentId: string): Promise<JobRow[]> {
    await ensureReady();
    const r = await db.query<JobRow>(
      "SELECT * FROM jobs WHERE parent_id = $1 ORDER BY created_at",
      [parentId],
    );
    return r.rows;
  },

  /** Update heartbeat_at to NOW(). Called periodically by running pipelines. */
  async heartbeat(db: Db, id: string): Promise<void> {
    await ensureReady();
    await db.query(
      "UPDATE jobs SET heartbeat_at = NOW(), updated_at = CURRENT_TIMESTAMP WHERE id = $1",
      [id],
    );
  },

  /**
   * Atomically claim every stale row (no heartbeat in the last `staleAfterSec`
   * seconds, status pending or running) by bumping its heartbeat. Returns the
   * pre-claim snapshot so the caller can decide whether to restart or fail it.
   *
   * Race-safe across multiple booting instances: only one `UPDATE … RETURNING`
   * sees each row, because the second instance's heartbeat predicate fails
   * once the first instance writes NOW().
   */
  async claimStale(db: Db, staleAfterSec: number): Promise<JobRow[]> {
    await ensureReady();
    const r = await db.query<JobRow>(
      `UPDATE jobs
         SET heartbeat_at = NOW(), updated_at = CURRENT_TIMESTAMP
       WHERE status IN ('pending', 'running')
         AND (heartbeat_at IS NULL OR heartbeat_at < NOW() - make_interval(secs => $1))
       RETURNING *`,
      [staleAfterSec],
    );
    return r.rows;
  },

  /**
   * Bump restart_count by 1 and return the new value. Caller uses this to
   * enforce a max-restart cap before re-invoking the pipeline.
   */
  async incrementRestart(db: Db, id: string): Promise<number> {
    await ensureReady();
    const r = await db.query<{ restart_count: number }>(
      `UPDATE jobs
         SET restart_count = restart_count + 1,
             heartbeat_at = NOW(),
             updated_at = CURRENT_TIMESTAMP
       WHERE id = $1
       RETURNING restart_count`,
      [id],
    );
    return r.rows[0]?.restart_count ?? 0;
  },

  // ── Queue worker helpers ──
  //
  // The inbox queue (src/cro/queue/) uses these to relay `pending` rows into
  // `running` under a per-queue concurrency cap. `create` already inserts as
  // `pending`, so the enqueue side needs no new method — routes simply stop
  // flipping the row to `running` themselves.

  /** Count `running` jobs whose type is in the given set (a queue's cap denominator). */
  async countRunningByTypes(db: Db, types: readonly string[]): Promise<number> {
    await ensureReady();
    const r = await db.query<{ n: number }>(
      "SELECT COUNT(*)::int AS n FROM jobs WHERE status = 'running' AND type = ANY($1::text[])",
      [types as string[]],
    );
    return r.rows[0]?.n ?? 0;
  },

  /**
   * Atomically claim up to `limit` of the oldest `pending` jobs whose type is
   * in `types`, flipping them to `running` and stamping a heartbeat. Returns
   * the claimed rows (post-update).
   *
   * `FOR UPDATE SKIP LOCKED` guarantees no two workers (across instances or
   * concurrent ticks) claim the same row — a second claimant skips rows the
   * first has locked. This is the transactional-inbox relay step.
   */
  async claimPending(db: Db, types: readonly string[], limit: number): Promise<JobRow[]> {
    await ensureReady();
    if (limit <= 0) return [];
    const r = await db.query<JobRow>(
      `UPDATE jobs
         SET status = 'running',
             heartbeat_at = NOW(),
             updated_at = CURRENT_TIMESTAMP
       WHERE id IN (
         SELECT id FROM jobs
          WHERE status = 'pending'
            AND type = ANY($1::text[])
            AND (next_attempt_at IS NULL OR next_attempt_at <= NOW())
          ORDER BY next_attempt_at NULLS FIRST, created_at
          FOR UPDATE SKIP LOCKED
          LIMIT $2
       )
       RETURNING *`,
      [types as string[], limit],
    );
    return r.rows;
  },

  /**
   * Atomically claim every `running` job whose heartbeat is stale (older than
   * `staleAfterSec`, or never set) by bumping its heartbeat, and return the
   * pre-bump snapshot so the caller can requeue or fail it based on
   * `restart_count`. Race-safe across workers via `FOR UPDATE SKIP LOCKED`.
   *
   * Only targets `running` — `pending` jobs are simply waiting for a slot and
   * are never "stale".
   */
  async claimStaleRunning(db: Db, staleAfterSec: number): Promise<JobRow[]> {
    await ensureReady();
    const r = await db.query<JobRow>(
      `UPDATE jobs
         SET heartbeat_at = NOW(), updated_at = CURRENT_TIMESTAMP
       WHERE id IN (
         SELECT id FROM jobs
          WHERE status = 'running'
            AND (heartbeat_at IS NULL OR heartbeat_at < NOW() - make_interval(secs => $1))
          FOR UPDATE SKIP LOCKED
       )
       RETURNING *`,
      [staleAfterSec],
    );
    return r.rows;
  },

  /**
   * Return a stalled/failed job to the `pending` inbox so the worker
   * re-dispatches it under the cap. Clears the heartbeat (a pending row has no
   * live owner) and next_attempt_at (crash-reclaimed jobs retry immediately,
   * no backoff), but preserves restart_count/retry_count — the caller bumps
   * those separately.
   */
  async resetToPending(db: Db, id: string, step?: string): Promise<void> {
    await ensureReady();
    await db.query(
      "UPDATE jobs SET status = 'pending', heartbeat_at = NULL, next_attempt_at = NULL, step = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $1",
      [id, step ?? null],
    );
  },

  /**
   * Reschedule a job that failed with a TRANSIENT error for a later retry:
   * back to `pending`, but not claimable until `delaySec` from now
   * (next_attempt_at). Bumps retry_count and records the error. Returns the
   * new retry_count so the caller can log the attempt number.
   *
   * Deterministic failures should NOT come here — use `fail` for those.
   */
  async scheduleRetry(
    db: Db,
    id: string,
    delaySec: number,
    error: string,
  ): Promise<number> {
    await ensureReady();
    const r = await db.query<{ retry_count: number }>(
      `UPDATE jobs
         SET status = 'pending',
             heartbeat_at = NULL,
             error = $2,
             retry_count = retry_count + 1,
             next_attempt_at = NOW() + make_interval(secs => $3),
             step = $4,
             updated_at = CURRENT_TIMESTAMP
       WHERE id = $1
       RETURNING retry_count`,
      [id, error, delaySec, `Retry scheduled in ${delaySec}s`],
    );
    return r.rows[0]?.retry_count ?? 0;
  },

  /**
   * Manual coarse retry (POST /api/jobs/:id/retry). Resets a terminal job to
   * `pending` with a fresh restart budget and clears the prior error/result,
   * so the worker re-runs it from scratch using the persisted request payload.
   * Returns the updated row, or null if the job doesn't exist.
   */
  async requeueForRetry(db: Db, id: string): Promise<JobRow | null> {
    await ensureReady();
    const r = await db.query<JobRow>(
      `UPDATE jobs
         SET status = 'pending',
             heartbeat_at = NULL,
             next_attempt_at = NULL,
             error = NULL,
             result = NULL,
             restart_count = 0,
             retry_count = 0,
             step = 'Requeued by manual retry',
             updated_at = CURRENT_TIMESTAMP
       WHERE id = $1
       RETURNING *`,
      [id],
    );
    return r.rows[0] ?? null;
  },
};

// ── Task repo ──

export const taskRepo = {
  async create(
    db: Db,
    id: string,
    jobId: string,
    name: string,
    metadata?: Record<string, unknown>,
  ): Promise<void> {
    await ensureReady();
    await db.query(
      "INSERT INTO tasks (id, job_id, name, status, metadata) VALUES ($1, $2, $3, 'pending', $4)",
      [id, jobId, name, metadata ? JSON.stringify(metadata) : null],
    );
  },

  async start(db: Db, id: string): Promise<void> {
    await ensureReady();
    await db.query(
      "UPDATE tasks SET status = 'running', started_at = NOW(), updated_at = CURRENT_TIMESTAMP WHERE id = $1",
      [id],
    );
  },

  async complete(db: Db, id: string, metadata?: Record<string, unknown>): Promise<void> {
    await ensureReady();
    if (metadata) {
      await db.query(
        "UPDATE tasks SET status = 'complete', completed_at = NOW(), metadata = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2",
        [JSON.stringify(metadata), id],
      );
    } else {
      await db.query(
        "UPDATE tasks SET status = 'complete', completed_at = NOW(), updated_at = CURRENT_TIMESTAMP WHERE id = $1",
        [id],
      );
    }
  },

  async fail(
    db: Db,
    id: string,
    error: string,
    metadata?: Record<string, unknown>,
  ): Promise<void> {
    await ensureReady();
    if (metadata) {
      await db.query(
        "UPDATE tasks SET status = 'failed', completed_at = NOW(), error = $1, metadata = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $3",
        [error, JSON.stringify(metadata), id],
      );
    } else {
      await db.query(
        "UPDATE tasks SET status = 'failed', completed_at = NOW(), error = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2",
        [error, id],
      );
    }
  },

  async getByJobId(db: Db, jobId: string): Promise<TaskRow[]> {
    await ensureReady();
    const r = await db.query<TaskRow>(
      "SELECT * FROM tasks WHERE job_id = $1 ORDER BY created_at",
      [jobId],
    );
    return r.rows;
  },

  async getById(db: Db, id: string): Promise<TaskRow | null> {
    await ensureReady();
    const r = await db.query<TaskRow>("SELECT * FROM tasks WHERE id = $1", [id]);
    return r.rows[0] ?? null;
  },

  async countByStatus(db: Db, jobId: string): Promise<Record<TaskStatus, number>> {
    await ensureReady();
    const r = await db.query<{ status: TaskStatus; count: string }>(
      "SELECT status, COUNT(*)::text as count FROM tasks WHERE job_id = $1 GROUP BY status",
      [jobId],
    );
    const counts: Record<TaskStatus, number> = {
      pending: 0,
      running: 0,
      complete: 0,
      failed: 0,
    };
    for (const row of r.rows) {
      counts[row.status] = Number(row.count);
    }
    return counts;
  },
};

// ── Console / debug-layer repos ──────────────────────────────────────────────

export interface LlmCallLogRow {
  readonly id: string;
  readonly audit_id: string | null;
  readonly job_id: string | null;
  readonly task_name: string | null;
  readonly provider: string;
  readonly model: string;
  readonly op: string;
  readonly prompt_name: string | null;
  readonly input: string | null;
  readonly output: string | null;
  readonly outcome: string;
  readonly error: string | null;
  readonly duration_ms: number;
  readonly input_tokens: number | null;
  readonly output_tokens: number | null;
  readonly started_at: string;
}

export interface InsertLlmCallInput {
  readonly id: string;
  readonly auditId?: string | null;
  readonly jobId?: string | null;
  readonly taskName?: string | null;
  readonly provider: string;
  readonly model: string;
  readonly op: string;
  readonly promptName?: string | null;
  readonly input?: string | null;
  readonly output?: string | null;
  readonly outcome: string;
  readonly error?: string | null;
  readonly durationMs: number;
  readonly inputTokens?: number | null;
  readonly outputTokens?: number | null;
}

export const llmCallLogRepo = {
  async insert(db: Db, row: InsertLlmCallInput): Promise<void> {
    await ensureReady();
    await db.query(
      `INSERT INTO llm_call_log (
         id, audit_id, job_id, task_name, provider, model, op, prompt_name,
         input, output, outcome, error, duration_ms, input_tokens, output_tokens
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
      [
        row.id,
        row.auditId ?? null,
        row.jobId ?? null,
        row.taskName ?? null,
        row.provider,
        row.model,
        row.op,
        row.promptName ?? null,
        row.input ?? null,
        row.output ?? null,
        row.outcome,
        row.error ?? null,
        row.durationMs,
        row.inputTokens ?? null,
        row.outputTokens ?? null,
      ],
    );
  },

  async listByAuditId(db: Db, auditId: string): Promise<LlmCallLogRow[]> {
    await ensureReady();
    const r = await db.query<LlmCallLogRow>(
      "SELECT * FROM llm_call_log WHERE audit_id = $1 ORDER BY started_at ASC",
      [auditId],
    );
    return r.rows;
  },

  async getById(db: Db, id: string): Promise<LlmCallLogRow | null> {
    await ensureReady();
    const r = await db.query<LlmCallLogRow>(
      "SELECT * FROM llm_call_log WHERE id = $1",
      [id],
    );
    return r.rows[0] ?? null;
  },

  async listRecent(db: Db, limit = 100): Promise<LlmCallLogRow[]> {
    await ensureReady();
    const r = await db.query<LlmCallLogRow>(
      "SELECT * FROM llm_call_log ORDER BY started_at DESC LIMIT $1",
      [limit],
    );
    return r.rows;
  },
};

export interface PromptOverrideRow {
  readonly name: string;
  readonly content: string;
  readonly updated_at: string;
  readonly updated_by: string | null;
}

export const promptOverrideRepo = {
  async upsert(
    db: Db,
    name: string,
    content: string,
    updatedBy?: string,
  ): Promise<void> {
    await ensureReady();
    await db.query(
      `INSERT INTO prompt_overrides (name, content, updated_at, updated_by)
       VALUES ($1, $2, CURRENT_TIMESTAMP, $3)
       ON CONFLICT (name) DO UPDATE SET
         content = EXCLUDED.content,
         updated_at = CURRENT_TIMESTAMP,
         updated_by = EXCLUDED.updated_by`,
      [name, content, updatedBy ?? null],
    );
  },

  async getByName(db: Db, name: string): Promise<PromptOverrideRow | null> {
    await ensureReady();
    const r = await db.query<PromptOverrideRow>(
      "SELECT * FROM prompt_overrides WHERE name = $1",
      [name],
    );
    return r.rows[0] ?? null;
  },

  async listAll(db: Db): Promise<PromptOverrideRow[]> {
    await ensureReady();
    const r = await db.query<PromptOverrideRow>(
      "SELECT * FROM prompt_overrides ORDER BY name",
    );
    return r.rows;
  },

  async delete(db: Db, name: string): Promise<void> {
    await ensureReady();
    await db.query("DELETE FROM prompt_overrides WHERE name = $1", [name]);
  },

  /** Replace all overrides with the given map atomically. */
  async replaceAll(
    db: Db,
    overrides: Record<string, string>,
    updatedBy?: string,
  ): Promise<void> {
    await ensureReady();
    const client = await db.connect();
    try {
      await client.query("BEGIN");
      await client.query("DELETE FROM prompt_overrides");
      for (const [name, content] of Object.entries(overrides)) {
        await client.query(
          `INSERT INTO prompt_overrides (name, content, updated_at, updated_by)
           VALUES ($1, $2, CURRENT_TIMESTAMP, $3)`,
          [name, content, updatedBy ?? null],
        );
      }
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  },
};

export interface PromptPresetRow {
  readonly id: string;
  readonly name: string;
  readonly description: string | null;
  readonly overrides: string;
  readonly created_at: string;
  readonly created_by: string | null;
}

export const promptPresetRepo = {
  async create(
    db: Db,
    id: string,
    name: string,
    description: string | null,
    overrides: Record<string, string>,
    createdBy?: string,
  ): Promise<void> {
    await ensureReady();
    await db.query(
      `INSERT INTO prompt_presets (id, name, description, overrides, created_by)
       VALUES ($1, $2, $3, $4, $5)`,
      [id, name, description, JSON.stringify(overrides), createdBy ?? null],
    );
  },

  async listAll(db: Db): Promise<PromptPresetRow[]> {
    await ensureReady();
    const r = await db.query<PromptPresetRow>(
      "SELECT * FROM prompt_presets ORDER BY created_at DESC",
    );
    return r.rows;
  },

  async getById(db: Db, id: string): Promise<PromptPresetRow | null> {
    await ensureReady();
    const r = await db.query<PromptPresetRow>(
      "SELECT * FROM prompt_presets WHERE id = $1",
      [id],
    );
    return r.rows[0] ?? null;
  },

  async delete(db: Db, id: string): Promise<void> {
    await ensureReady();
    await db.query("DELETE FROM prompt_presets WHERE id = $1", [id]);
  },
};
