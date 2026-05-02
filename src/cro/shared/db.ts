/**
 * CRO SQLite database — ported from testa-cro-agent server.ts
 *
 * Three tables: feedback, analyses, roadmaps.
 * 12-hour TTL cleanup runs on startup and hourly.
 */

import Database from "better-sqlite3";
import type { TaskRow, TaskStatus } from "./types.js";

// ── Init ──

export function createCroDatabase(path = "cro_feedback.db"): Database.Database {
  const db = new Database(path);

  db.exec(`
    CREATE TABLE IF NOT EXISTS feedback (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      test_name TEXT,
      hypothesis TEXT,
      vote INTEGER,
      timestamp DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS roadmaps (
      id TEXT PRIMARY KEY,
      data TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS analyses (
      id TEXT PRIMARY KEY,
      data TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL,
      parent_id TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      step TEXT,
      result TEXT,
      error TEXT,
      metadata TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL,
      name TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      started_at TEXT,
      completed_at TEXT,
      error TEXT,
      metadata TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_tasks_job_id ON tasks(job_id)
  `);

  // Per-page observations recorded during a crawl. Lets us:
  //   - Survive a VM restart mid-audit (observations rehydrate on resume)
  //   - Power /api/audit/:id/debug with richer per-URL detail
  //   - Track observation failures separately from successes
  db.exec(`
    CREATE TABLE IF NOT EXISTS audit_observations (
      analysis_id TEXT NOT NULL,
      page_url TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'recorded',
      data TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (analysis_id, page_url)
    )
  `);

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_audit_obs_analysis ON audit_observations(analysis_id)
  `);

  return db;
}

// ── Cleanup ──

export function cleanupExpiredRecords(db: Database.Database): void {
  try {
    const info1 = db
      .prepare("DELETE FROM analyses WHERE created_at < datetime('now', '-12 hours')")
      .run();
    const info2 = db
      .prepare("DELETE FROM roadmaps WHERE created_at < datetime('now', '-12 hours')")
      .run();
    const info3 = db
      .prepare("DELETE FROM feedback WHERE timestamp < datetime('now', '-12 hours')")
      .run();
    const info4 = db
      .prepare("DELETE FROM jobs WHERE created_at < datetime('now', '-12 hours')")
      .run();
    const info5 = db
      .prepare("DELETE FROM tasks WHERE created_at < datetime('now', '-12 hours')")
      .run();
    const info6 = db
      .prepare("DELETE FROM audit_observations WHERE created_at < datetime('now', '-12 hours')")
      .run();
    const total =
      info1.changes + info2.changes + info3.changes + info4.changes +
      info5.changes + info6.changes;
    if (total > 0) {
      console.log(
        `TTL cleanup: removed ${info1.changes} analyses, ${info2.changes} roadmaps, ` +
          `${info3.changes} feedback, ${info6.changes} observations`,
      );
    }
  } catch (err) {
    console.error("TTL cleanup error:", err);
  }
}

export function startCleanupInterval(
  db: Database.Database,
): ReturnType<typeof setInterval> {
  cleanupExpiredRecords(db);
  return setInterval(() => cleanupExpiredRecords(db), 60 * 60 * 1000);
}

// ── Feedback repo ──

export const feedbackRepo = {
  insert(
    db: Database.Database,
    testName: string,
    hypothesis: string,
    vote: number,
  ): void {
    db.prepare(
      "INSERT INTO feedback (test_name, hypothesis, vote) VALUES (?, ?, ?)",
    ).run(testName, hypothesis, vote);
  },

  listAll(db: Database.Database): unknown[] {
    return db
      .prepare("SELECT * FROM feedback ORDER BY timestamp DESC")
      .all();
  },

  getLikedRecent(
    db: Database.Database,
    limit = 10,
  ): { test_name: string; hypothesis: string }[] {
    return db
      .prepare(
        "SELECT test_name, hypothesis FROM feedback WHERE vote = 1 ORDER BY timestamp DESC LIMIT ?",
      )
      .all(limit) as { test_name: string; hypothesis: string }[];
  },
};

// ── Analysis repo ──

export const analysisRepo = {
  save(db: Database.Database, id: string, data: string): void {
    db.prepare("INSERT INTO analyses (id, data) VALUES (?, ?)").run(id, data);
  },

  update(db: Database.Database, id: string, data: string): void {
    db.prepare("UPDATE analyses SET data = ? WHERE id = ?").run(data, id);
  },

  getById(db: Database.Database, id: string): string | null {
    const row = db
      .prepare("SELECT data FROM analyses WHERE id = ?")
      .get(id) as { data: string } | undefined;
    return row?.data ?? null;
  },
};

// ── Audit observations repo ──

export interface ObservationRow {
  readonly analysis_id: string;
  readonly page_url: string;
  readonly status: "recorded" | "failed";
  readonly data: string | null;
  readonly created_at: string;
}

export const observationRepo = {
  /** Record a successful observation. Idempotent — repeated URLs upsert. */
  upsertRecorded(
    db: Database.Database,
    analysisId: string,
    pageUrl: string,
    data: string,
  ): void {
    db.prepare(
      `INSERT INTO audit_observations (analysis_id, page_url, status, data)
       VALUES (?, ?, 'recorded', ?)
       ON CONFLICT(analysis_id, page_url) DO UPDATE SET
         status = 'recorded',
         data = excluded.data`,
    ).run(analysisId, pageUrl, data);
  },

  /** Record a failed observation (visual-analyst returned null). */
  upsertFailed(
    db: Database.Database,
    analysisId: string,
    pageUrl: string,
  ): void {
    db.prepare(
      `INSERT INTO audit_observations (analysis_id, page_url, status, data)
       VALUES (?, ?, 'failed', NULL)
       ON CONFLICT(analysis_id, page_url) DO UPDATE SET status = 'failed'`,
    ).run(analysisId, pageUrl);
  },

  /** Hydrate all observations for an analysis (used on resume). */
  listByAnalysis(
    db: Database.Database,
    analysisId: string,
  ): ObservationRow[] {
    return db
      .prepare(
        "SELECT analysis_id, page_url, status, data, created_at FROM audit_observations WHERE analysis_id = ? ORDER BY created_at",
      )
      .all(analysisId) as ObservationRow[];
  },

  countByStatus(
    db: Database.Database,
    analysisId: string,
  ): { recorded: number; failed: number } {
    const rows = db
      .prepare(
        "SELECT status, COUNT(*) as count FROM audit_observations WHERE analysis_id = ? GROUP BY status",
      )
      .all(analysisId) as { status: string; count: number }[];
    let recorded = 0;
    let failed = 0;
    for (const r of rows) {
      if (r.status === "recorded") recorded = r.count;
      else if (r.status === "failed") failed = r.count;
    }
    return { recorded, failed };
  },
};

// ── Roadmap repo ──

export const roadmapRepo = {
  save(db: Database.Database, id: string, data: string): void {
    db.prepare("INSERT INTO roadmaps (id, data) VALUES (?, ?)").run(id, data);
  },

  getById(db: Database.Database, id: string): string | null {
    const row = db
      .prepare("SELECT data FROM roadmaps WHERE id = ?")
      .get(id) as { data: string } | undefined;
    return row?.data ?? null;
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
  readonly created_at: string;
  readonly updated_at: string;
}

export const jobRepo = {
  create(
    db: Database.Database,
    id: string,
    type: string,
    metadata?: Record<string, unknown>,
    parentId?: string,
  ): void {
    db.prepare(
      "INSERT INTO jobs (id, type, parent_id, status, metadata) VALUES (?, ?, ?, 'pending', ?)",
    ).run(id, type, parentId ?? null, metadata ? JSON.stringify(metadata) : null);
  },

  updateStatus(
    db: Database.Database,
    id: string,
    status: string,
    step?: string,
  ): void {
    db.prepare(
      "UPDATE jobs SET status = ?, step = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
    ).run(status, step ?? null, id);
  },

  complete(db: Database.Database, id: string, result: unknown): void {
    db.prepare(
      "UPDATE jobs SET status = 'complete', result = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
    ).run(JSON.stringify(result), id);
  },

  fail(db: Database.Database, id: string, error: string): void {
    db.prepare(
      "UPDATE jobs SET status = 'failed', error = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
    ).run(error, id);
  },

  getById(db: Database.Database, id: string): JobRow | null {
    return (
      db.prepare("SELECT * FROM jobs WHERE id = ?").get(id) as JobRow | undefined
    ) ?? null;
  },

  getByParentId(db: Database.Database, parentId: string): JobRow[] {
    return db
      .prepare("SELECT * FROM jobs WHERE parent_id = ? ORDER BY created_at")
      .all(parentId) as JobRow[];
  },
};

// ── Task repo ──

export const taskRepo = {
  create(
    db: Database.Database,
    id: string,
    jobId: string,
    name: string,
    metadata?: Record<string, unknown>,
  ): void {
    db.prepare(
      "INSERT INTO tasks (id, job_id, name, status, metadata) VALUES (?, ?, ?, 'pending', ?)",
    ).run(id, jobId, name, metadata ? JSON.stringify(metadata) : null);
  },

  start(db: Database.Database, id: string): void {
    db.prepare(
      "UPDATE tasks SET status = 'running', started_at = datetime('now'), updated_at = CURRENT_TIMESTAMP WHERE id = ?",
    ).run(id);
  },

  complete(db: Database.Database, id: string, metadata?: Record<string, unknown>): void {
    if (metadata) {
      db.prepare(
        "UPDATE tasks SET status = 'complete', completed_at = datetime('now'), metadata = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
      ).run(JSON.stringify(metadata), id);
    } else {
      db.prepare(
        "UPDATE tasks SET status = 'complete', completed_at = datetime('now'), updated_at = CURRENT_TIMESTAMP WHERE id = ?",
      ).run(id);
    }
  },

  fail(db: Database.Database, id: string, error: string): void {
    db.prepare(
      "UPDATE tasks SET status = 'failed', completed_at = datetime('now'), error = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
    ).run(error, id);
  },

  getByJobId(db: Database.Database, jobId: string): TaskRow[] {
    return db
      .prepare("SELECT * FROM tasks WHERE job_id = ? ORDER BY created_at")
      .all(jobId) as TaskRow[];
  },

  getById(db: Database.Database, id: string): TaskRow | null {
    return (
      db.prepare("SELECT * FROM tasks WHERE id = ?").get(id) as TaskRow | undefined
    ) ?? null;
  },

  countByStatus(
    db: Database.Database,
    jobId: string,
  ): Record<TaskStatus, number> {
    const rows = db
      .prepare(
        "SELECT status, COUNT(*) as count FROM tasks WHERE job_id = ? GROUP BY status",
      )
      .all(jobId) as { status: TaskStatus; count: number }[];

    const counts: Record<TaskStatus, number> = { pending: 0, running: 0, complete: 0, failed: 0 };
    for (const row of rows) {
      counts[row.status] = row.count;
    }
    return counts;
  },
};
