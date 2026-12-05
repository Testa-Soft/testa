/**
 * Job dispatch — turn a claimed `jobs` row into a running pipeline.
 *
 * Shared by the queue worker for both freshly-claimed `pending` jobs and jobs
 * requeued after a stall. Parses the persisted request payload from
 * `jobs.metadata` (the same payload the routes stored), validates it against
 * the request schema, and hands off to the fire-and-forget launchers in
 * `audit/runner.ts`. Those launchers own the terminal `complete`/`failed`
 * transition, so dispatch returns as soon as the pipeline is kicked off.
 *
 * On an unusable payload the job is failed here (there's nothing to run), and
 * the function returns `false` so the worker can log the drop.
 */

import type { AuditOrchestrator } from "../orchestrator.js";
import { jobRepo, type Db, type JobRow } from "../shared/db.js";
import { AuditRequestSchema, RoadmapRequestSchema } from "../shared/types.js";
import { startAudit, startRoadmap } from "../audit/runner.js";
import { createLogger } from "../../logger.js";

const log = createLogger("cro-queue");

export interface DispatchDeps {
  readonly orchestrator: AuditOrchestrator;
  readonly db: Db;
  readonly appUrl: string;
}

/**
 * Kick off the pipeline for a claimed job. The row is expected to already be
 * `running` (claimPending flips it). Returns true when a pipeline was started,
 * false when the job was failed due to a bad/missing payload.
 */
export async function dispatchJob(deps: DispatchDeps, job: JobRow): Promise<boolean> {
  const { orchestrator, db, appUrl } = deps;

  if (!job.metadata) {
    log.warn({ jobId: job.id, type: job.type }, "job has no persisted request payload — failing");
    await jobRepo.fail(db, job.id, "dispatch failed: no persisted request payload");
    return false;
  }

  let metadata: unknown;
  try {
    metadata = JSON.parse(job.metadata);
  } catch {
    log.warn({ jobId: job.id }, "job metadata is not valid JSON — failing");
    await jobRepo.fail(db, job.id, "dispatch failed: invalid persisted metadata JSON");
    return false;
  }

  if (job.type === "audit") {
    const parsed = AuditRequestSchema.safeParse(metadata);
    if (!parsed.success) {
      log.warn({ jobId: job.id, issues: parsed.error.issues }, "audit payload failed validation");
      await jobRepo.fail(db, job.id, "dispatch failed: persisted audit request is invalid");
      return false;
    }
    log.info({ jobId: job.id }, "dispatching audit");
    startAudit(orchestrator, db, appUrl, job.id, parsed.data);
    return true;
  }

  if (job.type === "roadmap") {
    const parsed = RoadmapRequestSchema.safeParse(metadata);
    if (!parsed.success) {
      log.warn({ jobId: job.id, issues: parsed.error.issues }, "roadmap payload failed validation");
      await jobRepo.fail(db, job.id, "dispatch failed: persisted roadmap request is invalid");
      return false;
    }
    log.info({ jobId: job.id }, "dispatching roadmap");
    startRoadmap(orchestrator, db, appUrl, job.id, parsed.data);
    return true;
  }

  log.warn({ jobId: job.id, type: job.type }, "unknown job type — failing");
  await jobRepo.fail(db, job.id, `dispatch failed: unknown job type "${job.type}"`);
  return false;
}
