/**
 * Audit routes — POST /api/audit, POST /api/audit/:id/roadmap, GET /api/audit/:id
 *
 * Long-running operations return 202 and fire webhooks on completion.
 */

import { Hono } from "hono";
import type { AuditOrchestrator, AuditAnalysisResult, RoadmapGenerationResult } from "../orchestrator.js";
import { analysisRepo } from "../shared/db.js";
import type Database from "better-sqlite3";

/**
 * Reshape orchestrator result into v1-compatible AnalysisResult shape.
 *
 * v1 returns: { id, overallAssessment, testIdeas, analysisId, shareUrl }
 * We keep that shape and add insights/competitive as additive fields.
 */
function toV1Shape(result: AuditAnalysisResult, baseUrl: string) {
  return {
    analysisId: result.analysisId,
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

    // Generate auditId upfront so we can return it immediately
    const auditId = generateId();

    // Run audit in background — don't await
    const auditPromise = orchestrator.runAudit({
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
    });

    // Store the promise so polling can check status
    auditPromises.set(auditId, auditPromise);
    auditPromise
      .then((result) => {
        // Reshape to v1-compatible AnalysisResult before storing
        auditResults.set(auditId, { status: "complete", result: toV1Shape(result, appUrl) });
        auditIdToAnalysisId.set(auditId, result.analysisId);
      })
      .catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`[audit] Audit ${auditId} failed:`, msg);
        auditResults.set(auditId, { status: "failed", error: msg });
      })
      .finally(() => {
        auditPromises.delete(auditId);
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

    // Resolve the actual analysisId (audit may have used a different ID)
    const analysisId = auditIdToAnalysisId.get(id) ?? id;

    // Verify the analysis exists
    const raw = analysisRepo.getById(db, analysisId);
    if (!raw) {
      return c.json({ error: "Audit/analysis not found" }, 404);
    }

    const roadmapId = generateId();

    // Run roadmap in background
    const roadmapPromise = orchestrator.generateRoadmap({
      auditId: analysisId,
      likedSlugs,
      objective,
      trafficVolume,
      monthlyTransactions,
      webhookUrl,
      webhookSecret,
    });

    roadmapPromises.set(roadmapId, roadmapPromise);
    roadmapPromise
      .then((result) => {
        roadmapResults.set(roadmapId, {
          status: "complete",
          result: toV1RoadmapShape(result, appUrl),
        });
      })
      .catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`[audit] Roadmap ${roadmapId} failed:`, msg);
        roadmapResults.set(roadmapId, { status: "failed", error: msg });
      })
      .finally(() => {
        roadmapPromises.delete(roadmapId);
      });

    return c.json({ auditId: id, roadmapId, status: "started" }, 202);
  });

  /**
   * GET /api/audit/:id — Poll audit status.
   *
   * Returns current status: started, complete, or failed.
   */
  app.get("/api/audit/:id", (c) => {
    const id = c.req.param("id");

    // Check if still running
    if (auditPromises.has(id)) {
      return c.json({ auditId: id, status: "running" });
    }

    // Check completed results
    const result = auditResults.get(id);
    if (result) {
      return c.json({ auditId: id, ...result });
    }

    // Maybe it's an analysisId — check the DB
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

  return app;
}

// ── In-memory state for async operations ──
// (In production, use Redis or a proper job queue)

const auditPromises = new Map<string, Promise<unknown>>();
const auditResults = new Map<string, { status: string; result?: unknown; error?: string }>();
const auditIdToAnalysisId = new Map<string, string>();
const roadmapPromises = new Map<string, Promise<unknown>>();
const roadmapResults = new Map<string, { status: string; result?: unknown; error?: string }>();

function generateId(): string {
  return (
    Math.random().toString(36).substring(2, 15) +
    Math.random().toString(36).substring(2, 15)
  );
}
