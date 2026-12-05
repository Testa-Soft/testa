/**
 * BackgroundTaskManager — tracks, retries, and awaits background agent work.
 *
 * Each task is a fire-and-forget promise with:
 *  - Exponential backoff retry (default 2 retries)
 *  - Status tracking per analysis (pending/running/done/failed)
 *  - waitForAgent() to block on a specific agent completing
 *  - allSettled() / hasFailed() for roadmap-phase polling
 */

import type { CrawlerLogger } from '../../workflows/funnel-crawl/types.js';
import { type Db, taskRepo } from './db.js';

// ── Types ──

export interface BackgroundTaskStatus {
  readonly id: string;
  readonly analysisId: string;
  readonly agentName: string;
  readonly status: 'pending' | 'running' | 'done' | 'failed';
  readonly startedAt: Date;
  readonly completedAt?: Date;
  readonly error?: string;
  readonly retryCount: number;
  readonly maxRetries: number;
}

interface MutableTaskState {
  readonly id: string;
  readonly analysisId: string;
  readonly agentName: string;
  status: 'pending' | 'running' | 'done' | 'failed';
  readonly startedAt: Date;
  completedAt?: Date;
  error?: string;
  retryCount: number;
  readonly maxRetries: number;
  readonly resolve: () => void;
  readonly promise: Promise<void>;
  /** DB task ID — set when db + jobId are provided. */
  readonly dbTaskId?: string;
}

export interface EnqueueOptions<T> {
  readonly analysisId: string;
  readonly agentName: string;
  readonly fn: () => Promise<T>;
  readonly onComplete: (result: T) => void | Promise<void>;
  readonly maxRetries?: number;
  /** Job ID for DB task tracking. If provided (along with db), a task record is created. */
  readonly jobId?: string;
}

// ── Manager ──

export class BackgroundTaskManager {
  private readonly tasks = new Map<string, MutableTaskState>();
  private readonly logger: CrawlerLogger;
  private readonly db?: Db;
  private nextId = 1;

  constructor(logger?: CrawlerLogger, db?: Db) {
    this.logger = logger ?? {
      info: (msg: string) => console.log(`[bg-tasks] ${msg}`),
      warning: (msg: string) => console.warn(`[bg-tasks] ${msg}`),
      error: (msg: string) => console.error(`[bg-tasks] ${msg}`),
    };
    this.db = db;
  }

  /**
   * Enqueue a background task. Starts immediately, retries on failure.
   * Returns the task ID.
   */
  enqueue<T>(opts: EnqueueOptions<T>): string {
    const id = `bg-${this.nextId++}`;
    let resolve: () => void;
    const promise = new Promise<void>((r) => {
      resolve = r;
    });

    // Create + start DB task record if db and jobId are provided.
    // Writes are async; we fire them off (with logged error handling) so
    // enqueue() stays synchronous and returns the in-memory task id immediately.
    let dbTaskId: string | undefined;
    if (this.db && opts.jobId) {
      const db = this.db;
      const jobId = opts.jobId;
      const agentName = opts.agentName;
      dbTaskId = `task-${agentName}-${Date.now()}`;
      const id = dbTaskId;
      (async () => {
        try {
          await taskRepo.create(db, id, jobId, agentName);
          await taskRepo.start(db, id);
        } catch (err) {
          this.logger.error(
            `[bg-tasks] DB task create failed for ${agentName}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      })();
    }

    const state: MutableTaskState = {
      id,
      analysisId: opts.analysisId,
      agentName: opts.agentName,
      status: 'running',
      startedAt: new Date(),
      retryCount: 0,
      maxRetries: opts.maxRetries ?? 2,
      resolve: resolve!,
      promise,
      dbTaskId,
    };

    this.tasks.set(id, state);
    this.logger.info(
      `[bg-tasks] enqueued ${opts.agentName} (id=${id}, analysisId=${opts.analysisId}, maxRetries=${state.maxRetries})`,
    );
    this.run(state, opts.fn, opts.onComplete);
    return id;
  }

  /** Get all task statuses for an analysis. */
  getByAnalysisId(analysisId: string): readonly BackgroundTaskStatus[] {
    const results: BackgroundTaskStatus[] = [];
    for (const task of this.tasks.values()) {
      if (task.analysisId === analysisId) {
        results.push(toStatus(task));
      }
    }
    return results;
  }

  /** True when every task for an analysis is done or failed. */
  allSettled(analysisId: string): boolean {
    for (const task of this.tasks.values()) {
      if (task.analysisId === analysisId) {
        if (task.status === 'pending' || task.status === 'running') {
          return false;
        }
      }
    }
    return true;
  }

  /** True if any task for an analysis has permanently failed. */
  hasFailed(analysisId: string): boolean {
    for (const task of this.tasks.values()) {
      if (task.analysisId === analysisId && task.status === 'failed') {
        return true;
      }
    }
    return false;
  }

  /**
   * Wait for a specific agent to settle (done or failed). Throws if the
   * agent was never enqueued — a previous version logged a warning and
   * silently returned, which masked a real bug where a trigger
   * precondition kept an agent from ever firing while the orchestrator
   * still awaited it.
   */
  async waitForAgent(analysisId: string, agentName: string): Promise<void> {
    for (const task of this.tasks.values()) {
      if (task.analysisId === analysisId && task.agentName === agentName) {
        await task.promise;
        return;
      }
    }
    throw new Error(
      `waitForAgent: no task enqueued for ${agentName} in ${analysisId} — ` +
        `the trigger precondition likely never matched`,
    );
  }

  /** Wait for all tasks for an analysis to settle. */
  async waitForAll(analysisId: string): Promise<void> {
    const promises: Promise<void>[] = [];
    for (const task of this.tasks.values()) {
      if (task.analysisId === analysisId) {
        promises.push(task.promise);
      }
    }
    await Promise.all(promises);
  }

  // ── Private ──

  private async run<T>(
    state: MutableTaskState,
    fn: () => Promise<T>,
    onComplete: (result: T) => void | Promise<void>,
  ): Promise<void> {
    while (true) {
      const attemptStart = Date.now();
      try {
        this.logger.info(
          `[${state.agentName}] attempt ${state.retryCount + 1}/${state.maxRetries + 1}`,
        );
        const result = await fn();
        const elapsed = Date.now() - attemptStart;
        const totalMs = state.startedAt ? Date.now() - state.startedAt.getTime() : elapsed;
        state.status = 'done';
        state.completedAt = new Date();
        this.logger.info(
          `[${state.agentName}] settled → done in ${totalMs}ms ` +
            `(attempt ${state.retryCount + 1}/${state.maxRetries + 1}, this attempt ${elapsed}ms)`,
        );
        this.completeDbTask(state);

        try {
          await onComplete(result);
        } catch (err) {
          this.logger.error(
            `[${state.agentName}] onComplete error: ${err instanceof Error ? err.message : String(err)}`,
          );
        }

        state.resolve();
        return;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);

        if (state.retryCount < state.maxRetries) {
          state.retryCount++;
          // Exponential backoff with jitter: 3s, 6s, 12s ...
          const delay = 3000 * Math.pow(2, state.retryCount - 1);
          const jitter = Math.random() * 1000;
          this.logger.warning(
            `[${state.agentName}] failed (attempt ${state.retryCount}/${state.maxRetries + 1}): ${msg}. ` +
              `Retrying in ${Math.round(delay + jitter)}ms`,
          );
          await new Promise((r) => setTimeout(r, delay + jitter));
        } else {
          const totalMs = state.startedAt ? Date.now() - state.startedAt.getTime() : 0;
          state.status = 'failed';
          state.completedAt = new Date();
          state.error = msg;
          this.logger.error(
            `[${state.agentName}] settled → failed after ${totalMs}ms, ` +
              `${state.maxRetries + 1} attempts: ${msg}`,
          );
          this.failDbTask(state, msg);
          state.resolve(); // resolve (not reject) so waitForAgent doesn't throw
          return;
        }
      }
    }
  }

  private completeDbTask(state: MutableTaskState): void {
    if (!this.db || !state.dbTaskId) return;
    const db = this.db;
    const id = state.dbTaskId;
    const agentName = state.agentName;
    const logger = this.logger;
    // Retry up to 3 times with a short delay — a transient DB error must not
    // leave the task permanently stuck in "running" in the DB.
    (async () => {
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          await taskRepo.complete(db, id);
          return;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (attempt < 3) {
            logger.warning(
              `[bg-tasks] DB task complete failed for ${agentName} (attempt ${attempt}/3): ${msg} — retrying in 2s`,
            );
            await new Promise((r) => setTimeout(r, 2_000));
          } else {
            logger.error(
              `[bg-tasks] DB task complete failed for ${agentName} after 3 attempts: ${msg}`,
            );
          }
        }
      }
    })();
  }

  private failDbTask(state: MutableTaskState, error: string): void {
    if (!this.db || !state.dbTaskId) return;
    const db = this.db;
    const id = state.dbTaskId;
    const agentName = state.agentName;
    const logger = this.logger;
    // Same retry policy as completeDbTask — can't let "failed" tasks stay
    // as "running" in the DB due to a transient write error.
    (async () => {
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          await taskRepo.fail(db, id, error);
          return;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (attempt < 3) {
            logger.warning(
              `[bg-tasks] DB task fail failed for ${agentName} (attempt ${attempt}/3): ${msg} — retrying in 2s`,
            );
            await new Promise((r) => setTimeout(r, 2_000));
          } else {
            logger.error(
              `[bg-tasks] DB task fail failed for ${agentName} after 3 attempts: ${msg}`,
            );
          }
        }
      }
    })();
  }
}

function toStatus(task: MutableTaskState): BackgroundTaskStatus {
  return {
    id: task.id,
    analysisId: task.analysisId,
    agentName: task.agentName,
    status: task.status,
    startedAt: task.startedAt,
    completedAt: task.completedAt,
    error: task.error,
    retryCount: task.retryCount,
    maxRetries: task.maxRetries,
  };
}
