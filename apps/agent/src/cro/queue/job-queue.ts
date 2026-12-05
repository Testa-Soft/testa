/**
 * Durable inbox job queue worker.
 *
 * The routes write audit/roadmap requests to the `jobs` table as `pending`
 * (the inbox) and return immediately. This worker is the relay: on a fixed
 * interval it (1) requeues jobs abandoned by a dead process, then (2) for each
 * queue, claims as many `pending` jobs as its concurrency cap allows and
 * dispatches them.
 *
 * Why a poll loop rather than start-on-request:
 *   - It bounds concurrency. N simultaneous requests enqueue N rows, but only
 *     `cap` run at once — the rest wait as `pending`. This is what stops a
 *     burst of roadmaps from collectively blowing the LLM provider's limits.
 *   - It subsumes crash recovery. A job whose owning process died stops
 *     heartbeating; the next tick reclaims and requeues it (bounded by the
 *     restart budget), so recovery is continuous instead of boot-only.
 *
 * Concurrency accounting is DB-driven: each tick counts `running` rows for the
 * queue and claims up to `cap - running`. The count-then-claim pair is not one
 * atomic statement, so across MULTIPLE instances the cap is per-process (a
 * brief over-cap is possible; `FOR UPDATE SKIP LOCKED` still guarantees no job
 * is double-dispatched). On the current single-instance deploy that makes it a
 * strict global cap. To make it strict across instances, wrap reclaim+pump in
 * a `pg_advisory_xact_lock(hashtext('queue:'||name))` transaction.
 */

import { jobRepo, type Db } from "../shared/db.js";
import { createLogger } from "../../logger.js";
import { QUEUE } from "../../config.js";
import { getQueues, type QueueDef } from "./queue-config.js";
import { dispatchJob, type DispatchDeps } from "./dispatch.js";

const log = createLogger("cro-queue");

export interface JobQueueOptions extends DispatchDeps {
  /** Queues to service. Defaults to `getQueues()`. */
  readonly queues?: readonly QueueDef[];
  /** Poll interval in ms. Defaults to config. */
  readonly pollMs?: number;
  /** Stale-heartbeat threshold in seconds. Defaults to config. */
  readonly staleAfterSec?: number;
  /** Max automatic requeues of a stalled job. Defaults to config. */
  readonly maxRestarts?: number;
}

export class JobQueueWorker {
  private readonly deps: DispatchDeps;
  private readonly db: Db;
  private readonly queues: readonly QueueDef[];
  private readonly pollMs: number;
  private readonly staleAfterSec: number;
  private readonly maxRestarts: number;

  private timer: ReturnType<typeof setInterval> | null = null;
  private ticking = false;

  constructor(options: JobQueueOptions) {
    this.deps = {
      orchestrator: options.orchestrator,
      db: options.db,
      appUrl: options.appUrl,
    };
    this.db = options.db;
    this.queues = options.queues ?? getQueues();
    this.pollMs = options.pollMs ?? QUEUE.pollMs;
    this.staleAfterSec = options.staleAfterSec ?? QUEUE.staleAfterSec;
    this.maxRestarts = options.maxRestarts ?? QUEUE.maxRestarts;
  }

  /** Begin polling. Runs one tick immediately, then every `pollMs`. Idempotent. */
  start(): void {
    if (this.timer) return;
    log.info(
      {
        queues: this.queues.map((q) => ({ name: q.name, cap: q.cap, types: q.types })),
        pollMs: this.pollMs,
      },
      "job queue worker started",
    );
    void this.tick();
    this.timer = setInterval(() => void this.tick(), this.pollMs);
    // Don't keep the event loop alive on account of the worker alone.
    this.timer.unref?.();
  }

  /** Stop polling. Does not cancel in-flight pipelines. */
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /**
   * One sweep: reclaim stalled jobs, then pump each queue. Guarded against
   * re-entrancy so a slow tick can't overlap the next interval.
   */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      await this.reclaimStale();
      for (const queue of this.queues) {
        await this.pump(queue);
      }
    } catch (err) {
      log.error(
        { err: err instanceof Error ? err.message : String(err) },
        "queue tick failed",
      );
    } finally {
      this.ticking = false;
    }
  }

  /**
   * Find `running` jobs whose owning process died (stale heartbeat) and either
   * requeue them (under the restart budget) or fail them once the budget is
   * spent. Requeued jobs go back to `pending` and are picked up by `pump`
   * under the normal cap.
   */
  private async reclaimStale(): Promise<void> {
    const stale = await jobRepo.claimStaleRunning(this.db, this.staleAfterSec);
    if (stale.length === 0) return;

    log.warn({ count: stale.length }, "reclaiming stalled job(s)");
    for (const job of stale) {
      // restart_count is the pre-bump value (claimStaleRunning only touches
      // heartbeat), so this is the number of prior requeues.
      if (job.restart_count >= this.maxRestarts) {
        log.error(
          { jobId: job.id, type: job.type, restartCount: job.restart_count },
          "stalled job exceeded restart budget — failing",
        );
        await jobRepo.fail(
          this.db,
          job.id,
          `process crashed and exceeded restart budget (${this.maxRestarts})`,
        );
        continue;
      }
      const nextCount = await jobRepo.incrementRestart(this.db, job.id);
      await jobRepo.resetToPending(
        this.db,
        job.id,
        `Requeued after stall (attempt ${nextCount}/${this.maxRestarts})`,
      );
      log.warn(
        { jobId: job.id, type: job.type, attempt: nextCount },
        "stalled job requeued",
      );
    }
  }

  /** Claim and dispatch up to `cap - running` pending jobs for one queue. */
  private async pump(queue: QueueDef): Promise<void> {
    const running = await jobRepo.countRunningByTypes(this.db, queue.types);
    const available = queue.cap - running;
    if (available <= 0) return;

    const claimed = await jobRepo.claimPending(this.db, queue.types, available);
    if (claimed.length === 0) return;

    log.info(
      { queue: queue.name, claimed: claimed.length, running, cap: queue.cap },
      "dispatching claimed jobs",
    );
    for (const job of claimed) {
      // dispatchJob fails the job on a bad payload; guard the launcher itself
      // so a synchronous throw doesn't leave the row stuck at `running`.
      try {
        await dispatchJob(this.deps, job);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log.error({ jobId: job.id, err: msg }, "dispatch threw — failing job");
        await jobRepo.fail(this.db, job.id, `dispatch error: ${msg}`).catch(() => {});
      }
    }
  }
}
