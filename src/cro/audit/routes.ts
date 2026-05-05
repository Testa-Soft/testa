/**
 * Audit routes — POST /api/audit, POST /api/audit/:id/roadmap, GET /api/audit/:id,
 *                GET /api/jobs/:id, GET /api/audit/:id/roadmap/:roadmapId
 *
 * Long-running operations return 202 and fire webhooks on completion.
 * Job state is persisted in Postgres via jobRepo and the full request
 * payload is stored in jobs.metadata so the boot-time recovery sweep
 * (shared/recovery.ts) can re-invoke the orchestrator after a crash.
 */

import { Hono } from "hono";
import type { AuditOrchestrator } from "../orchestrator.js";
import { analysisRepo, jobRepo, taskRepo, type Db } from "../shared/db.js";
import {
  AuditRequestSchema,
  RoadmapRequestSchema,
  type AuditRequest,
  type RoadmapRequest,
} from "../shared/types.js";
import { startAudit, startRoadmap } from "./runner.js";

export function createAuditRoutes(
  orchestrator: AuditOrchestrator,
  db: Db,
  appUrl: string,
): Hono {
  const app = new Hono();

  /**
   * POST /api/audit — Start a new CRO audit.
   *
   * Persists the full request body in jobs.metadata so the recovery sweep
   * can re-invoke the orchestrator with the same inputs after a crash.
   */
  app.post("/api/audit", async (c) => {
    const body = await c.req.json();
    const parsed = AuditRequestSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: "invalid request", issues: parsed.error.issues },
        400,
      );
    }
    const request: AuditRequest = parsed.data;

    const auditId = generateId();

    await jobRepo.create(db, auditId, "audit", request);
    await jobRepo.updateStatus(db, auditId, "running", "Starting audit");
    await jobRepo.heartbeat(db, auditId);

    startAudit(orchestrator, db, appUrl, auditId, request);

    return c.json({ auditId, status: "started" }, 202);
  });

  /**
   * POST /api/audit/:id/roadmap — Generate roadmap from completed audit.
   *
   * Persists the full request body (including resolved analysisId) so the
   * recovery sweep can re-run the roadmap pipeline if the process dies
   * mid-generation.
   */
  app.post("/api/audit/:id/roadmap", async (c) => {
    const id = c.req.param("id");
    const body = await c.req.json();

    // Resolve the analysisId from the audit job's metadata before validating.
    let analysisId = id;
    const auditJob = await jobRepo.getById(db, id);
    if (auditJob?.metadata) {
      const meta = JSON.parse(auditJob.metadata);
      if (meta.analysisId) {
        analysisId = meta.analysisId;
      }
    }

    const parsed = RoadmapRequestSchema.safeParse({
      ...body,
      auditId: id,
      analysisId,
    });
    if (!parsed.success) {
      return c.json(
        { error: "invalid request", issues: parsed.error.issues },
        400,
      );
    }
    const request: RoadmapRequest = parsed.data;

    if (request.likedSlugs.length === 0) {
      return c.json({ error: "likedSlugs array is required" }, 400);
    }

    // Verify the analysis exists
    const raw = await analysisRepo.getById(db, request.analysisId);
    if (!raw) {
      return c.json({ error: "Audit/analysis not found" }, 404);
    }

    const roadmapId = generateId();

    await jobRepo.create(db, roadmapId, "roadmap", request, id);
    await jobRepo.updateStatus(db, roadmapId, "running", "Starting roadmap generation");
    await jobRepo.heartbeat(db, roadmapId);

    startRoadmap(orchestrator, db, appUrl, roadmapId, request);

    return c.json({ auditId: id, roadmapId, status: "started" }, 202);
  });

  /**
   * GET /api/audit/:id — Poll audit status.
   *
   * Returns current status: pending, running, complete, or failed.
   */
  app.get("/api/audit/:id", async (c) => {
    const id = c.req.param("id");

    // Check job table first
    const job = await jobRepo.getById(db, id);
    if (job) {
      if (job.status === "complete" && job.result) {
        return c.json({
          auditId: id,
          status: "complete",
          result: JSON.parse(job.result),
        });
      }
      if (job.status === "failed") {
        return c.json({
          auditId: id,
          status: "failed",
          error: job.error,
        });
      }
      // pending or running
      return c.json({
        auditId: id,
        status: job.status,
        step: job.step,
      });
    }

    // Fallback: maybe it's an analysisId — check the DB directly
    const raw = await analysisRepo.getById(db, id);
    if (raw) {
      const stored = JSON.parse(raw);
      return c.json({
        auditId: id,
        status: "complete",
        result: {
          analysisId: id,
          overallAssessment: stored.result?.overallAssessment ?? "",
          testIdeas: stored.result?.testIdeas ?? [],
          shareUrl: `${appUrl}/?analysis=${id}`,
          ...(stored.insights ? { insights: stored.insights } : {}),
          ...(stored.competitive ? { competitive: stored.competitive } : {}),
        },
      });
    }

    return c.json({ error: "Audit not found" }, 404);
  });

  /**
   * GET /api/jobs/:id — Generic job status endpoint.
   *
   * Returns job status, step, result/error, and child jobs.
   */
  app.get("/api/jobs/:id", async (c) => {
    const id = c.req.param("id");
    const job = await jobRepo.getById(db, id);

    if (!job) {
      return c.json({ error: "Job not found" }, 404);
    }

    const children = await jobRepo.getByParentId(db, id);
    const taskCounts = await taskRepo.countByStatus(db, id);
    const totalTasks = taskCounts.pending + taskCounts.running + taskCounts.complete + taskCounts.failed;

    return c.json({
      id: job.id,
      type: job.type,
      status: job.status,
      step: job.step,
      parentId: job.parent_id,
      result: job.result ? JSON.parse(job.result) : null,
      error: job.error,
      metadata: job.metadata ? JSON.parse(job.metadata) : null,
      heartbeatAt: job.heartbeat_at,
      restartCount: job.restart_count,
      createdAt: job.created_at,
      updatedAt: job.updated_at,
      taskSummary: {
        total: totalTasks,
        ...taskCounts,
      },
      children: children.map((child) => ({
        id: child.id,
        type: child.type,
        status: child.status,
        step: child.step,
        error: child.error,
        createdAt: child.created_at,
        updatedAt: child.updated_at,
      })),
    });
  });

  /**
   * GET /api/jobs/:id/tasks — List all tasks for a job.
   *
   * Returns tasks sorted by creation time with computed durationMs.
   */
  app.get("/api/jobs/:id/tasks", async (c) => {
    const id = c.req.param("id");

    // Verify job exists
    const job = await jobRepo.getById(db, id);
    if (!job) {
      return c.json({ error: "Job not found" }, 404);
    }

    const tasks = await taskRepo.getByJobId(db, id);

    return c.json({
      jobId: id,
      tasks: tasks.map((task) => {
        const startMs = task.started_at ? new Date(task.started_at).getTime() : null;
        const endMs = task.completed_at ? new Date(task.completed_at).getTime() : null;
        const durationMs = startMs && endMs ? endMs - startMs : null;

        return {
          id: task.id,
          name: task.name,
          status: task.status,
          startedAt: task.started_at,
          completedAt: task.completed_at,
          durationMs,
          error: task.error,
          metadata: task.metadata ? JSON.parse(task.metadata) : null,
          createdAt: task.created_at,
        };
      }),
    });
  });

  /**
   * GET /api/audit/:id/roadmap/:roadmapId — Poll roadmap job status.
   */
  app.get("/api/audit/:id/roadmap/:roadmapId", async (c) => {
    const roadmapId = c.req.param("roadmapId");
    const job = await jobRepo.getById(db, roadmapId);

    if (!job) {
      return c.json({ error: "Roadmap job not found" }, 404);
    }

    if (job.status === "complete" && job.result) {
      return c.json({
        roadmapId,
        status: "complete",
        result: JSON.parse(job.result),
      });
    }

    if (job.status === "failed") {
      return c.json({
        roadmapId,
        status: "failed",
        error: job.error,
      });
    }

    return c.json({
      roadmapId,
      status: job.status,
      step: job.step,
    });
  });

  return app;
}

function generateId(): string {
  return (
    Math.random().toString(36).substring(2, 15) +
    Math.random().toString(36).substring(2, 15)
  );
}
