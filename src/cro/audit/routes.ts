/**
 * Audit routes — POST /api/audit, POST /api/audit/:id/roadmap, GET /api/audit/:id,
 *                GET /api/jobs/:id, POST /api/jobs/:id/retry,
 *                GET /api/audit/:id/roadmap/:roadmapId
 *
 * Long-running operations are ENQUEUED, not started inline: the handler writes
 * the request to the `jobs` table as `pending` (the durable inbox) with the
 * full payload in jobs.metadata, and returns 202. The background queue worker
 * (src/cro/queue/) relays pending jobs into execution under a per-queue
 * concurrency cap, so a burst of requests can't collectively blow the LLM
 * provider's limits. The persisted payload also lets the worker re-run a job
 * after a crash. Clients poll GET /api/audit/:id (or /api/jobs/:id) for the
 * real state (`pending` → `running` → `complete`/`failed`).
 */

import { promises as fs } from "node:fs";
import path from "node:path";
import { Hono } from "hono";
import { analysisRepo, jobRepo, taskRepo, type Db } from "../shared/db.js";
import {
  AuditRequestSchema,
  RoadmapRequestSchema,
  type AuditRequest,
  type RoadmapRequest,
} from "../shared/types.js";
import { VARIATION_ROOT } from "../../workflows/variation-generator/storage/variation-store.js";

export function createAuditRoutes(db: Db, appUrl: string): Hono {
  const app = new Hono();

  /**
   * POST /api/audit — Enqueue a new CRO audit.
   *
   * Persists the full request body in jobs.metadata (status `pending`). The
   * queue worker picks it up under the analysis-queue cap and the recovery
   * sweep can re-invoke the orchestrator with the same inputs after a crash.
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

    // Enqueue only — the worker flips this to `running` and dispatches it.
    await jobRepo.create(db, auditId, "audit", request);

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

    // Enqueue only — the worker relays this pending roadmap into execution
    // under the analysis-queue cap.
    await jobRepo.create(db, roadmapId, "roadmap", request, id);

    return c.json({ auditId: id, roadmapId, status: "started" }, 202);
  });

  /**
   * POST /api/audit/:id/regenerate — Re-analyse with the same screenshots.
   *
   * Starts a new audit job with `skipCrawl: true`, reusing the original
   * crawl's runId so the orchestrator loads screenshots from disk instead
   * of launching a browser. Returns the new auditId immediately (202).
   */
  app.post("/api/audit/:id/regenerate", async (c) => {
    const id = c.req.param("id");

    const job = await jobRepo.getById(db, id);
    if (!job) return c.json({ error: "Audit not found" }, 404);

    const meta = job.metadata ? JSON.parse(job.metadata) : {};
    const originalRunId: string | undefined = meta.runId;
    if (!originalRunId) {
      return c.json(
        { error: "Original crawl runId not found — cannot re-analyse" },
        400,
      );
    }

    const newRequest: AuditRequest = {
      startUrl: meta.startUrl ?? "",
      runId: originalRunId,
      skipCrawl: true,
      name: meta.name,
      objective: meta.objective,
      trafficVolume: meta.trafficVolume,
      monthlyTransactions: meta.monthlyTransactions,
      conversionRate: meta.conversionRate,
      testEmail: meta.testEmail,
      viewportWidth: meta.viewportWidth,
      viewportHeight: meta.viewportHeight,
      // Inherit webhook wiring from the original audit so downstream consumers
      // (crobot) receive the re-analysis results just like a fresh audit.
      // Without these, the re-run would complete silently and only the polling
      // console would ever see the new analysisId.
      webhookUrl: meta.webhookUrl,
      webhookSecret: meta.webhookSecret,
      screenshotsWebhookUrl: meta.screenshotsWebhookUrl,
      competitorsWebhookUrl: meta.competitorsWebhookUrl,
      // Inherit autoRoadmap from the original audit — if it ran with
      // auto-roadmap, the re-analysis should too.
      autoRoadmap: meta.autoRoadmap ?? false,
    };

    const newAuditId = generateId();

    // Enqueue only — re-analysis (skipCrawl) runs through the same worker.
    await jobRepo.create(db, newAuditId, "audit", newRequest);

    return c.json({ auditId: newAuditId, status: "started" }, 202);
  });

  /**
   * POST /api/jobs/:id/retry — Coarse, whole-job retry.
   *
   * Re-enqueues a terminal (failed/complete) job by resetting it to `pending`
   * with a fresh restart budget and clearing the prior error/result. The
   * worker re-runs it from scratch using the persisted request payload. For an
   * audit this re-crawls; to re-analyse existing screenshots without crawling,
   * use POST /api/audit/:id/regenerate instead.
   */
  app.post("/api/jobs/:id/retry", async (c) => {
    const id = c.req.param("id");
    const job = await jobRepo.getById(db, id);
    if (!job) return c.json({ error: "Job not found" }, 404);

    if (job.status === "pending" || job.status === "running") {
      return c.json(
        { error: `Job is already ${job.status}; nothing to retry`, status: job.status },
        409,
      );
    }
    if (!job.metadata) {
      return c.json(
        { error: "Job has no persisted request payload — cannot retry" },
        400,
      );
    }

    const updated = await jobRepo.requeueForRetry(db, id);
    if (!updated) return c.json({ error: "Job not found" }, 404);

    return c.json({ id, type: job.type, status: "queued" }, 202);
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
   * GET /api/audit/:id/debug — One-stop diagnostics for stuck pipelines.
   *
   * Returns: job + child jobs + tasks (with heartbeat ages, durations,
   * and last error), partial-field flags on the analyses row, and a
   * listing of variation files actually on disk for any roadmap children.
   * Use this when a pipeline is hung in production — it shows exactly
   * which task is taking the time and whether the variation files have
   * landed.
   */
  app.get("/api/audit/:id/debug", async (c) => {
    const id = c.req.param("id");
    const job = await jobRepo.getById(db, id);
    if (!job) {
      return c.json({ error: "Audit not found" }, 404);
    }

    const now = Date.now();
    const heartbeatAgeSec = job.heartbeat_at
      ? Math.round((now - new Date(job.heartbeat_at).getTime()) / 1000)
      : null;

    const meta = job.metadata ? JSON.parse(job.metadata) : {};
    const analysisId: string | undefined = meta.analysisId;

    const tasks = await taskRepo.getByJobId(db, id);
    const children = await jobRepo.getByParentId(db, id);

    let analysesPartial: Record<string, boolean> | null = null;
    if (analysisId) {
      const raw = await analysisRepo.getById(db, analysisId);
      if (raw) {
        const stored = JSON.parse(raw);
        analysesPartial = {
          hasResult: !!stored.result,
          hasInsights: !!stored.insights,
          hasCompetitive: !!stored.competitive,
          hasObservations: Array.isArray(stored.observations) && stored.observations.length > 0,
          hasSectionIndex: Array.isArray(stored.sectionIndex) && stored.sectionIndex.length > 0,
          hasCrawlAreaStats: Array.isArray(stored.crawlAreaStats) && stored.crawlAreaStats.length > 0,
        };
      }
    }

    // Variation files on disk (one entry per roadmap child)
    const variationsByRoadmap: Record<string, { runId: string | null; files: string[]; bytes: number }> = {};
    for (const child of children) {
      if (child.type !== "roadmap") continue;
      const childMeta = child.metadata ? JSON.parse(child.metadata) : {};
      const result = child.result ? JSON.parse(child.result) : null;
      const variationRunId: string | null =
        childMeta.variationRunId ??
        (result && Array.isArray(result.variations) && result.variations[0]?.variationUrl
          ? extractRunIdFromUrl(result.variations[0].variationUrl)
          : null);

      if (!variationRunId) {
        variationsByRoadmap[child.id] = { runId: null, files: [], bytes: 0 };
        continue;
      }
      try {
        const dir = path.join(VARIATION_ROOT, variationRunId);
        const files = await fs.readdir(dir);
        let totalBytes = 0;
        for (const f of files) {
          const stat = await fs.stat(path.join(dir, f)).catch(() => null);
          if (stat?.isFile()) totalBytes += stat.size;
        }
        variationsByRoadmap[child.id] = {
          runId: variationRunId,
          files,
          bytes: totalBytes,
        };
      } catch {
        variationsByRoadmap[child.id] = {
          runId: variationRunId,
          files: [],
          bytes: 0,
        };
      }
    }

    return c.json({
      job: {
        id: job.id,
        type: job.type,
        status: job.status,
        step: job.step,
        error: job.error,
        heartbeatAt: job.heartbeat_at,
        heartbeatAgeSec,
        restartCount: job.restart_count,
        createdAt: job.created_at,
        updatedAt: job.updated_at,
      },
      tasks: tasks.map((t) => {
        const startMs = t.started_at ? new Date(t.started_at).getTime() : null;
        const endMs = t.completed_at ? new Date(t.completed_at).getTime() : null;
        const durationMs = startMs ? (endMs ?? now) - startMs : null;
        return {
          id: t.id,
          name: t.name,
          status: t.status,
          startedAt: t.started_at,
          completedAt: t.completed_at,
          durationMs,
          error: t.error,
        };
      }),
      analyses: analysesPartial,
      children: children.map((child) => ({
        id: child.id,
        type: child.type,
        status: child.status,
        step: child.step,
        error: child.error,
        heartbeatAt: child.heartbeat_at,
        heartbeatAgeSec: child.heartbeat_at
          ? Math.round((now - new Date(child.heartbeat_at).getTime()) / 1000)
          : null,
        restartCount: child.restart_count,
      })),
      variationsByRoadmap,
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

/**
 * Pull the variation runId out of a deterministic variation URL.
 * Shape: `…/variations/{runId}/{filename}` — return the segment after
 * the literal `/variations/`. Returns null if the URL doesn't match.
 */
function extractRunIdFromUrl(url: string): string | null {
  const m = /\/variations\/([^/]+)\//.exec(url);
  return m?.[1] ?? null;
}
