/**
 * CRO SQLite database — ported from testa-cro-agent server.ts
 *
 * Three tables: feedback, analyses, roadmaps.
 * 12-hour TTL cleanup runs on startup and hourly.
 */

import Database from "better-sqlite3";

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
    const total = info1.changes + info2.changes + info3.changes;
    if (total > 0) {
      console.log(
        `TTL cleanup: removed ${info1.changes} analyses, ${info2.changes} roadmaps, ${info3.changes} feedback records`,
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
