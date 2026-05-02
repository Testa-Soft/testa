/**
 * Audit routes — POST /api/audit, POST /api/audit/:id/roadmap, GET /api/audit/:id,
 *                GET /api/jobs/:id, GET /api/audit/:id/roadmap/:roadmapId
 *
 * Long-running operations return 202 and fire webhooks on completion.
 * Job state is persisted in SQLite via jobRepo (survives restarts).
 */

import { Hono } from "hono";
import type { AuditOrchestrator, AuditAnalysisResult, RoadmapGenerationResult } from "../orchestrator.js";
import { analysisRepo, jobRepo, taskRepo, observationRepo } from "../shared/db.js";
import type Database from "better-sqlite3";
import { createLogger } from "../../logger.js";
import { metrics } from "../../observability/datadog-metrics.js";
import { logEvent } from "../../observability/event-log.js";
import {
  generateAuditId,
  generateRoadmapId,
  isAuditId,
} from "../shared/audit-id.js";

const log = createLogger("cro.audit.routes");

/**
 * Reshape orchestrator result into v1-compatible AnalysisResult shape.
 *
 * v1 returns: { id, overallAssessment, testIdeas, analysisId, shareUrl }
 * We keep that shape and add insights/competitive + runId as additive fields.
 *
 * `runId` is included so callers can fetch the raw funnel-crawl manifest at
 * `/screenshots/{runId}/manifest.json` for debugging — see CLAUDE.md for the
 * manifest URL contract.
 */
function toV1Shape(result: AuditAnalysisResult, baseUrl: string) {
  return {
    analysisId: result.analysisId,
    runId: result.runId,
    overallAssessment: result.overallAssessment,
    testIdeas: result.testIdeas,
    shareUrl: `${baseUrl}/?analysis=${result.analysisId}`,
    ...(result.insights ? { insights: result.insights } : {}),
    ...(result.competitive ? { competitive: result.competitive } : {}),
  };
}

/**
 * Reshape roadmap result into the flat shape that crobot's
 * GenerateRoadmapResponse::fromArray() + RoadmapReport::fromArray() expect.
 *
 * Flattens roadmapResult, insights, and competitive to top level.
 */
function toV1RoadmapShape(result: RoadmapGenerationResult, baseUrl: string) {
  return {
    roadmapId: result.roadmapId,
    shareUrl: `${baseUrl}/?roadmap=${result.roadmapId}`,
    // Flatten decision tree partial (summary, decisionTree, holisticStrategy, etc.)
    ...result.roadmapResult,
    // Flatten insights
    heuristicAnalysis: result.insights.heuristicAnalysis,
    designSystemInsights: result.insights.designSystemInsights,
    copywritingInsights: result.insights.copywritingInsights,
    businessModelAnalysis: result.insights.businessModelAnalysis,
    // Flatten competitive
    competitivePositioning: result.competitive.competitivePositioning,
    // Variation screenshots for matched test ideas
    variations: result.variations,
  };
}

export function createAuditRoutes(
  orchestrator: AuditOrchestrator,
  db: Database.Database,
  appUrl: string,
): Hono {
  const app = new Hono();

  /**
   * POST /api/audit — Start a new CRO audit.
   *
   * Kicks off crawl + analysis in the background, returns 202 immediately.
   * Fires webhook `audit.analysis.complete` when done (if webhookUrl provided).
   */
  app.post("/api/audit", async (c) => {
    const body = await c.req.json();
    const { startUrl, runId, webhookUrl, webhookSecret, name, maxPages, objective,
      trafficVolume, monthlyTransactions, conversionRate, testEmail,
      viewportWidth, viewportHeight } = body;

    if (!startUrl || typeof startUrl !== "string") {
      return c.json({ error: "startUrl is required" }, 400);
    }

    // Generate the canonical audit ID upfront so we can return it
    // immediately and use it as analysisId / runId / jobId everywhere.
    const auditId = generateAuditId();
    const auditStart = Date.now();

    logEvent(log, "info", {
      event: "AUDIT_REQUEST_RECEIVED",
      auditId,
      startUrl,
      name,
      maxPages,
      objective,
      hasWebhook: Boolean(webhookUrl),
    });
    metrics.count("audit.started", 1, {
      has_webhook: webhookUrl ? "true" : "false",
    });

    // Create job record in DB
    jobRepo.create(db, auditId, "audit", { startUrl, name });
    jobRepo.updateStatus(db, auditId, "running", "Starting audit");

    // Run audit in background — don't await
    orchestrator.runAudit({
      startUrl,
      runId,
      name,
      maxPages,
      objective,
      trafficVolume,
      monthlyTransactions,
      conversionRate,
      testEmail,
      viewportWidth,
      viewportHeight,
      webhookUrl,
      webhookSecret,
      jobId: auditId,
      auditId,
    })
      .then((result) => {
        const durationMs = Date.now() - auditStart;
        const v1Result = toV1Shape(result, appUrl);
        jobRepo.complete(db, auditId, v1Result);
        // analysisId === auditId in the unified-ID world, so the legacy
        // metadata mapping is redundant. Kept as a no-op write only when
        // they actually differ (won't happen for new audits).
        if (result.analysisId !== auditId) {
          const existing = jobRepo.getById(db, auditId);
          if (existing) {
            const meta = existing.metadata ? JSON.parse(existing.metadata) : {};
            meta.analysisId = result.analysisId;
            db.prepare(
              "UPDATE jobs SET metadata = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
            ).run(JSON.stringify(meta), auditId);
          }
        }
        logEvent(log, "info", {
          event: "AUDIT_COMPLETED",
          auditId,
          analysisId: result.analysisId,
          runId: result.runId,
          durationMs,
          pageCount: result.pageCount,
          observationCount: result.observationCount,
          testIdeaCount: result.testIdeas.length,
        });
        metrics.distribution("audit.duration_ms", durationMs);
        metrics.count("audit.completed", 1, { outcome: "success" });
      })
      .catch((err) => {
        const durationMs = Date.now() - auditStart;
        const msg = err instanceof Error ? err.message : String(err);
        logEvent(log, "error", {
          event: "AUDIT_FAILED",
          auditId,
          err: msg,
          durationMs,
        });
        jobRepo.fail(db, auditId, msg);
        metrics.distribution("audit.duration_ms", durationMs);
        metrics.count("audit.completed", 1, { outcome: "failure" });
      });

    return c.json({ auditId, status: "started" }, 202);
  });

  /**
   * POST /api/audit/:id/roadmap — Generate roadmap from completed audit.
   *
   * Requires the analysisId from the audit result (or auditId if mapped).
   * Returns 202 immediately, fires webhook `audit.roadmap.complete` when done.
   */
  app.post("/api/audit/:id/roadmap", async (c) => {
    const id = c.req.param("id");
    const body = await c.req.json();
    const { likedSlugs, webhookUrl, webhookSecret, objective,
      trafficVolume, monthlyTransactions } = body;

    if (!likedSlugs || !Array.isArray(likedSlugs) || likedSlugs.length === 0) {
      return c.json({ error: "likedSlugs array is required" }, 400);
    }

    // Resolve the actual analysisId from job metadata or direct match
    let analysisId = id;
    const auditJob = jobRepo.getById(db, id);
    if (auditJob?.metadata) {
      const meta = JSON.parse(auditJob.metadata);
      if (meta.analysisId) {
        analysisId = meta.analysisId;
      }
    }

    // Verify the analysis exists
    const raw = analysisRepo.getById(db, analysisId);
    if (!raw) {
      return c.json({ error: "Audit/analysis not found" }, 404);
    }

    // Roadmap ID derives from the audit ID + a sequence number (1, 2, ...)
    // when auditId is canonical. Falls back to a random ID for legacy
    // audits whose IDs don't fit the new prefix scheme.
    const roadmapId = isAuditId(id)
      ? generateRoadmapId(id, nextRoadmapSequence(db, id))
      : generateId();
    const roadmapStart = Date.now();

    logEvent(log, "info", {
      event: "ROADMAP_REQUEST_RECEIVED",
      auditId: id,
      analysisId,
      roadmapId,
      likedSlugCount: likedSlugs.length,
      likedSlugs,
    });
    metrics.count("roadmap.started", 1);

    // Create roadmap job in DB
    jobRepo.create(db, roadmapId, "roadmap", { auditId: id, analysisId }, id);
    jobRepo.updateStatus(db, roadmapId, "running", "Starting roadmap generation");

    // Run roadmap in background
    orchestrator.generateRoadmap({
      auditId: analysisId,
      likedSlugs,
      objective,
      trafficVolume,
      monthlyTransactions,
      webhookUrl,
      webhookSecret,
      roadmapJobId: roadmapId,
      roadmapId,
    })
      .then((result) => {
        const durationMs = Date.now() - roadmapStart;
        jobRepo.complete(db, roadmapId, toV1RoadmapShape(result, appUrl));
        logEvent(log, "info", {
          event: "ROADMAP_COMPLETED",
          roadmapId,
          auditId: id,
          durationMs,
          decisionTreeNodeCount: result.roadmapResult.decisionTree?.nodes?.length ?? 0,
          variationCount: result.variations.length,
        });
        metrics.distribution("roadmap.duration_ms", durationMs);
        metrics.count("roadmap.completed", 1, { outcome: "success" });
      })
      .catch((err) => {
        const durationMs = Date.now() - roadmapStart;
        const msg = err instanceof Error ? err.message : String(err);
        logEvent(log, "error", {
          event: "ROADMAP_FAILED",
          roadmapId,
          auditId: id,
          err: msg,
          durationMs,
        });
        jobRepo.fail(db, roadmapId, msg);
        metrics.distribution("roadmap.duration_ms", durationMs);
        metrics.count("roadmap.completed", 1, { outcome: "failure" });
      });

    return c.json({ auditId: id, roadmapId, status: "started" }, 202);
  });

  /**
   * GET /api/audit/:id — Poll audit status.
   *
   * Returns current status: pending, running, complete, or failed.
   */
  app.get("/api/audit/:id", (c) => {
    const id = c.req.param("id");

    // Check job table first
    const job = jobRepo.getById(db, id);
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
    const raw = analysisRepo.getById(db, id);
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
   * GET /api/audit/:id/debug — Inspect an audit's internal state.
   *
   * Returns the full classified pages list (with pageRole / pageType /
   * sectionRoles), per-page observations (with finding counts), the
   * computed crawlAreaStats, and links to the on-disk manifest +
   * screenshots so a partner can answer "why did this audit produce
   * these numbers?" without re-running the crawl.
   *
   * Gated behind a `?debug_token=...` query param matching the
   * `DEBUG_TOKEN` env var. Returns 404 when DEBUG_TOKEN isn't set in
   * the environment, so the route is invisible in production unless
   * explicitly enabled.
   */
  app.get("/api/audit/:id/debug", (c) => {
    const expectedToken = process.env["DEBUG_TOKEN"];
    if (!expectedToken) {
      // Gate is closed by default — pretend the route doesn't exist.
      return c.json({ error: "Not found" }, 404);
    }
    const providedToken = c.req.query("debug_token");
    if (providedToken !== expectedToken) {
      return c.json({ error: "Forbidden" }, 403);
    }

    const id = c.req.param("id");

    // Resolve the analysisId. For unified-ID audits, `id` is the
    // analysisId. For legacy audits, it might be a job ID with a
    // mapped analysisId in metadata.
    let analysisId = id;
    const job = jobRepo.getById(db, id);
    if (job?.metadata) {
      try {
        const meta = JSON.parse(job.metadata);
        if (meta.analysisId) analysisId = meta.analysisId;
      } catch {
        /* ignore malformed metadata */
      }
    }

    const raw = analysisRepo.getById(db, analysisId);
    if (!raw) {
      return c.json({ error: "Audit/analysis not found" }, 404);
    }

    let stored: Record<string, unknown>;
    try {
      stored = JSON.parse(raw);
    } catch {
      return c.json({ error: "Stored analysis is malformed JSON" }, 500);
    }

    const observations = Array.isArray(stored["observations"])
      ? (stored["observations"] as Array<{
          pageUrl?: string;
          issues?: unknown[];
          opportunities?: unknown[];
        }>)
      : [];
    const crawlAreaStats = Array.isArray(stored["crawlAreaStats"])
      ? stored["crawlAreaStats"]
      : [];
    const sectionIndex = Array.isArray(stored["sectionIndex"])
      ? stored["sectionIndex"]
      : [];
    const runId = typeof stored["runId"] === "string" ? stored["runId"] : null;

    // Pull live + failed observation rows from the dedicated table.
    // For audits started before C1 landed, this returns []; the
    // `observations` array on `stored` is the legacy fallback.
    const persistedObservations = observationRepo.listByAnalysis(db, analysisId);
    const observationCounts = observationRepo.countByStatus(db, analysisId);

    return c.json({
      auditId: id,
      analysisId,
      runId,
      manifestUrl: runId ? `/screenshots/${runId}/manifest.json` : null,
      transcriptUrl: runId ? `/screenshots/${runId}/transcript.json` : null,
      observationCount: observations.length || persistedObservations.length,
      observationCounts,
      observations: observations.map((obs) => ({
        pageUrl: obs.pageUrl ?? null,
        issuesCount: Array.isArray(obs.issues) ? obs.issues.length : 0,
        opportunitiesCount: Array.isArray(obs.opportunities)
          ? obs.opportunities.length
          : 0,
      })),
      persistedObservations: persistedObservations.map((row) => ({
        pageUrl: row.page_url,
        status: row.status,
        recordedAt: row.created_at,
      })),
      crawlAreaStats,
      sectionIndex,
      hasInsights: Boolean(stored["insights"]),
      hasCompetitive: Boolean(stored["competitive"]),
    });
  });

  /**
   * GET /api/jobs/:id — Generic job status endpoint.
   *
   * Returns job status, step, result/error, and child jobs.
   */
  app.get("/api/jobs/:id", (c) => {
    const id = c.req.param("id");
    const job = jobRepo.getById(db, id);

    if (!job) {
      return c.json({ error: "Job not found" }, 404);
    }

    const children = jobRepo.getByParentId(db, id);
    const taskCounts = taskRepo.countByStatus(db, id);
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
  app.get("/api/jobs/:id/tasks", (c) => {
    const id = c.req.param("id");

    // Verify job exists
    const job = jobRepo.getById(db, id);
    if (!job) {
      return c.json({ error: "Job not found" }, 404);
    }

    const tasks = taskRepo.getByJobId(db, id);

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
  app.get("/api/audit/:id/roadmap/:roadmapId", (c) => {
    const roadmapId = c.req.param("roadmapId");
    const job = jobRepo.getById(db, roadmapId);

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
 * Compute the next sequence number for a roadmap derived from `auditId`.
 * Counts existing `rmp_<suffix>_*` jobs in the jobs table, then increments.
 * Returns 1 for the first roadmap.
 */
function nextRoadmapSequence(db: Database.Database, auditId: string): number {
  const suffix = auditId.slice("aud_".length);
  const prefix = `rmp_${suffix}_`;
  const row = db
    .prepare<[string], { count: number }>(
      "SELECT COUNT(*) as count FROM jobs WHERE id LIKE ?",
    )
    .get(prefix + "%");
  return (row?.count ?? 0) + 1;
}
