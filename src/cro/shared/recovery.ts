/**
 * Boot-time recovery sweep for crashed CRO pipelines.
 *
 * Audits and roadmaps run as fire-and-forget background promises owned by
 * the Node process. If the process dies (Fly redeploy, OOM, panic), the
 * `jobs` row is left in `running` state with no live process to drive it.
 *
 * `recoverStaleJobs` runs once at startup, claims every stale row in a
 * single atomic UPDATE (race-safe across concurrent boots), and either:
 *   - re-invokes the orchestrator using the persisted request payload
 *     (`startAudit` / `startRoadmap`), incrementing `restart_count`, OR
 *   - if `restart_count` has reached MAX_RESTARTS, marks the job failed
 *     so polling clients see a final state.
 *
 * Re-running from scratch (no partial resume) is the deliberate trade-off:
 * Playwright + LLM in-flight state can't be restored, and audits cost cents.
 * Incremental checkpointing is left for a later phase.
 */

import type { AuditOrchestrator } from "../orchestrator.js";
import { jobRepo, type Db, type JobRow } from "./db.js";
import {
  AuditRequestSchema,
  RoadmapRequestSchema,
  type AuditRequest,
  type RoadmapRequest,
} from "./types.js";
import { startAudit, startRoadmap } from "../audit/runner.js";

/** Heartbeat must be older than this for the sweep to claim a row. */
const STALE_AFTER_SEC = 120;

/** Hard cap on automatic restarts to avoid poison-pill loops. */
const MAX_RESTARTS = 2;

export async function recoverStaleJobs(
  db: Db,
  orchestrator: AuditOrchestrator,
  appUrl: string,
): Promise<void> {
  let claimed: JobRow[];
  try {
    claimed = await jobRepo.claimStale(db, STALE_AFTER_SEC);
  } catch (err) {
    console.error(
      "[cro-recovery] claimStale failed:",
      err instanceof Error ? err.message : String(err),
    );
    return;
  }

  if (claimed.length === 0) {
    console.log("[cro-recovery] no stale jobs to recover");
    return;
  }

  console.log(`[cro-recovery] claimed ${claimed.length} stale job(s)`);

  for (const job of claimed) {
    await recoverOne(db, orchestrator, appUrl, job).catch((err) => {
      console.error(
        `[cro-recovery] ${job.id} recovery threw:`,
        err instanceof Error ? err.message : String(err),
      );
    });
  }
}

async function recoverOne(
  db: Db,
  orchestrator: AuditOrchestrator,
  appUrl: string,
  job: JobRow,
): Promise<void> {
  // restart_count is the count *before* this recovery attempt — claimStale
  // returns the pre-update snapshot.
  if (job.restart_count >= MAX_RESTARTS) {
    const msg = `process crashed and exceeded restart budget (${MAX_RESTARTS})`;
    console.warn(`[cro-recovery] ${job.id} (${job.type}) at restart cap, marking failed`);
    await jobRepo.fail(db, job.id, msg);
    return;
  }

  if (!job.metadata) {
    console.warn(
      `[cro-recovery] ${job.id} (${job.type}) has no persisted metadata, marking failed`,
    );
    await jobRepo.fail(db, job.id, "recovery failed: no persisted request payload");
    return;
  }

  let metadata: unknown;
  try {
    metadata = JSON.parse(job.metadata);
  } catch (err) {
    console.error(`[cro-recovery] ${job.id} metadata is not valid JSON:`, err);
    await jobRepo.fail(db, job.id, "recovery failed: invalid persisted metadata JSON");
    return;
  }

  const newCount = await jobRepo.incrementRestart(db, job.id);
  await jobRepo.updateStatus(
    db,
    job.id,
    "running",
    `Recovering from crash (attempt ${newCount}/${MAX_RESTARTS})`,
  );

  if (job.type === "audit") {
    const parsed = AuditRequestSchema.safeParse(metadata);
    if (!parsed.success) {
      console.error(
        `[cro-recovery] ${job.id} audit metadata failed schema validation:`,
        parsed.error.issues,
      );
      await jobRepo.fail(db, job.id, "recovery failed: persisted audit request is invalid");
      return;
    }
    console.log(
      `[cro-recovery] restarting audit ${job.id} (attempt ${newCount}/${MAX_RESTARTS})`,
    );
    const request: AuditRequest = parsed.data;
    startAudit(orchestrator, db, appUrl, job.id, request);
    return;
  }

  if (job.type === "roadmap") {
    const parsed = RoadmapRequestSchema.safeParse(metadata);
    if (!parsed.success) {
      console.error(
        `[cro-recovery] ${job.id} roadmap metadata failed schema validation:`,
        parsed.error.issues,
      );
      await jobRepo.fail(db, job.id, "recovery failed: persisted roadmap request is invalid");
      return;
    }
    console.log(
      `[cro-recovery] restarting roadmap ${job.id} (attempt ${newCount}/${MAX_RESTARTS})`,
    );
    const request: RoadmapRequest = parsed.data;
    startRoadmap(orchestrator, db, appUrl, job.id, request);
    return;
  }

  console.warn(
    `[cro-recovery] ${job.id} has unknown type "${job.type}", marking failed`,
  );
  await jobRepo.fail(db, job.id, `recovery failed: unknown job type "${job.type}"`);
}
