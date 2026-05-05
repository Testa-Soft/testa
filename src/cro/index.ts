/**
 * CRO module — composes all domain routes into a single Hono instance.
 *
 * Usage:
 *   const croApp = createCroRoutes({ geminiApiKey, apiKeySecret, dbPath, appUrl });
 *   app.route("/", croApp);
 */

import { Hono } from "hono";
import Anthropic from "@anthropic-ai/sdk";
import { createGeminiClient } from "./shared/gemini.js";
import { createCroDatabase, startCleanupInterval, type Db } from "./shared/db.js";
import { recoverStaleJobs } from "./shared/recovery.js";
import { croAuthMiddleware } from "./middleware.js";

import { createAnalysisService } from "./analysis/service.js";
import { createRoadmapService } from "./roadmap/service.js";
import { createFeedbackService } from "./feedback/service.js";
import { createIterateService } from "./iterate/service.js";
import { createOutcomeService } from "./outcome/service.js";

import { createAnalysisRoutes } from "./analysis/routes.js";
import { createRoadmapRoutes } from "./roadmap/routes.js";
import { createFeedbackRoutes } from "./feedback/routes.js";
import { createIterateRoutes } from "./iterate/routes.js";
import { createOutcomeRoutes } from "./outcome/routes.js";
import { createQuizRoutes } from "./quiz/routes.js";
import { createAuditRoutes } from "./audit/routes.js";
import { createCroServiceRoutes } from "./services/routes.js";
import { createConsoleRoutes } from "./console/routes.js";
import { installLlmCallRecorder } from "./console/llm-recorder.js";
import { refreshPromptCache } from "./console/prompt-registry.js";
import { CroServices } from "./services.js";
import { AuditOrchestrator } from "./orchestrator.js";
import { ClaudeClient } from "../ai/claude-client.js";
import { createCrawlerLogger } from "../logger.js";
import { MODELS } from "../config.js";
import type { CroConfig, CroProvider } from "./shared/types.js";

export function createCroRoutes(config: CroConfig): Hono {
  const ai = createGeminiClient(config.geminiApiKey);
  const db: Db = createCroDatabase();
  const appUrl = config.appUrl ?? "http://localhost:3005";

  // Resolve Anthropic client + provider
  const anthropic = config.anthropicApiKey
    ? new Anthropic({ apiKey: config.anthropicApiKey })
    : undefined;

  const provider: CroProvider =
    config.provider ??
    (process.env["CRO_PROVIDER"] as CroProvider | undefined) ??
    (anthropic ? "claude" : "gemini");

  if (anthropic) {
    console.log(`CRO provider: ${provider} (Anthropic client available, Gemini fallback ready)`);
  } else {
    console.log("CRO provider: gemini (no ANTHROPIC_API_KEY)");
  }

  // Start TTL cleanup interval
  startCleanupInterval(db);

  // ── Operator console wiring (additive, observation-only) ────────────────
  // Install the recorder before any audit runs so every LLM call inside an
  // audit context lands in `llm_call_log`. Warm the prompt-override cache
  // so getPrompt() returns the user-tuned content from the very first call.
  installLlmCallRecorder(db);
  refreshPromptCache(db).catch((err) => {
    console.error(
      "[cro-console] prompt cache warmup failed:",
      err instanceof Error ? err.message : String(err),
    );
  });

  // Services
  const analysisService = createAnalysisService(ai, db, appUrl, anthropic, provider);
  const roadmapService = createRoadmapService(ai, db, appUrl, anthropic, provider);
  const feedbackService = createFeedbackService(db);
  const iterateService = createIterateService(ai);
  const outcomeService = createOutcomeService(ai);

  // Audit orchestrator (requires both Anthropic + Gemini)
  const orchestrator = anthropic
    ? new AuditOrchestrator({
        anthropic,
        gemini: ai,
        db,
        appUrl,
        claude: new ClaudeClient({ model: MODELS.funnelCrawl }),
        logger: createCrawlerLogger("audit"),
      })
    : undefined;

  // Auth middleware
  const auth = croAuthMiddleware(config.apiKeySecret);

  // Compose routes
  const app = new Hono();

  // Public health check
  app.get("/api/ping", (c) => {
    return c.json({
      status: "alive",
      message: "CRO API is up",
      timestamp: new Date().toISOString(),
    });
  });

  // Public endpoints (no auth): GET analyses/:id, GET roadmaps/:id
  // These are mounted directly from their route modules (GET routes are public)
  const analysisRoutes = createAnalysisRoutes(analysisService);
  const roadmapRoutes = createRoadmapRoutes(roadmapService);
  const feedbackRoutes = createFeedbackRoutes(feedbackService);
  const iterateRoutes = createIterateRoutes(iterateService);
  const outcomeRoutes = createOutcomeRoutes(outcomeService);
  const quizRoutes = createQuizRoutes(analysisService, roadmapService);

  // Public GET endpoints (no auth)
  app.get("/api/analyses/:id", (c) => analysisRoutes.fetch(c.req.raw, c.env));
  app.get("/api/roadmaps/:id", (c) => roadmapRoutes.fetch(c.req.raw, c.env));
  app.get("/api/generate-roadmap", (c) => roadmapRoutes.fetch(c.req.raw, c.env));

  // Protected endpoints (auth required)
  app.use("/api/analyze", auth);
  app.use("/api/analyze-urls", auth);
  app.use("/api/feedback", auth);
  app.use("/api/feedback/*", auth);
  app.use("/api/iterate", auth);
  app.use("/api/generate-roadmap", auth);
  app.use("/api/roadmaps/save", auth);
  app.use("/api/analyze-outcome", auth);
  app.use("/api/quiz/*", auth);
  app.use("/api/audit", auth);
  app.use("/api/audit/*", auth);
  app.use("/api/cro/*", auth);
  app.use("/api/console/*", auth);

  // Mount all domain routes
  app.route("/", analysisRoutes);
  app.route("/", roadmapRoutes);
  app.route("/", feedbackRoutes);
  app.route("/", iterateRoutes);
  app.route("/", outcomeRoutes);
  app.route("/", quizRoutes);

  // Mount audit routes (only if orchestrator is available)
  if (orchestrator) {
    const auditRoutes = createAuditRoutes(orchestrator, db, appUrl);
    app.route("/", auditRoutes);

    // Boot-time crash recovery: scan for jobs whose owning process died and
    // either re-run them from their persisted request payload or mark them
    // failed once the restart cap is hit. Fire-and-forget — we don't block
    // server startup on it.
    recoverStaleJobs(db, orchestrator, appUrl).catch((err) => {
      console.error(
        "[cro-recovery] sweep failed at startup:",
        err instanceof Error ? err.message : String(err),
      );
    });
  }

  // Mount granular CRO service routes (requires Anthropic for synthesize)
  if (anthropic) {
    const croServices = new CroServices({ gemini: ai, anthropic });
    const serviceRoutes = createCroServiceRoutes(croServices);
    app.route("/", serviceRoutes);
  }

  // Mount the operator console routes (read audits/calls + edit prompts).
  // Available regardless of provider since it only reads existing state.
  const consoleRoutes = createConsoleRoutes(db, appUrl);
  app.route("/", consoleRoutes);

  return app;
}
