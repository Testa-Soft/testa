/**
 * CRO module — composes all domain routes into a single Hono instance.
 *
 * Usage:
 *   const croApp = createCroRoutes({ geminiApiKey, apiKeySecret, dbPath, appUrl });
 *   app.route("/", croApp);
 */

import { Hono } from "hono";
import type Anthropic from "@anthropic-ai/sdk";
import { createGeminiClient, isGeminiConfigured } from "./shared/gemini.js";
import { createAnthropicClient } from "../ai/anthropic-provider.js";
import { createCroDatabase, startCleanupInterval, type Db } from "./shared/db.js";
import { JobQueueWorker } from "./queue/job-queue.js";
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
import { MODELS, QUEUE } from "../config.js";
import type { CroConfig } from "./shared/types.js";

export function createCroRoutes(config: CroConfig): Hono {
  if (!config.anthropicApiKey) {
    throw new Error(
      "ANTHROPIC_API_KEY is required — powers every CRO LLM call after the Gemini exit",
    );
  }
  // Default provider is env-driven (LLM_PROVIDER=bedrock recommended for
  // CRO analytical paths — separate AWS quota in eu-central-1 avoids the
  // public-API peak-hour congestion). Falls back to direct API when
  // LLM_PROVIDER is unset.
  const anthropic: Anthropic = createAnthropicClient({
    apiKey: config.anthropicApiKey,
  });
  // Gemini is now optional. Only the variation-generator (image gen) and
  // a couple of legacy CroServices methods reach for it; everything
  // analytical runs on Claude. The factory picks Vertex (Express API key)
  // when GEMINI_VERTEX_API_KEY is set, else direct Gemini API. The
  // `geminiApiKey` config field is treated as an enable-flag at this
  // layer — when truthy, instantiate; the factory reads env directly.
  const gemini =
    config.geminiApiKey || isGeminiConfigured()
      ? createGeminiClient()
      : undefined;
  const db: Db = createCroDatabase();
  const appUrl = config.appUrl ?? "http://localhost:3005";

  console.log(
    `CRO module up — provider=claude${gemini ? " (+ gemini for variation gen)" : " (no gemini)"}`,
  );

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

  // Services — all Claude-backed now
  const analysisService = createAnalysisService(anthropic, db, appUrl);
  const roadmapService = createRoadmapService(anthropic, db, appUrl, gemini);
  const feedbackService = createFeedbackService(db);
  const iterateService = createIterateService(anthropic);
  const outcomeService = createOutcomeService(anthropic);

  // Audit orchestrator. Gemini is forwarded so the post-roadmap
  // background variation-image generation step (in orchestrator.ts
  // around line 692) can actually fire — without it, matches are
  // computed but `if (matches.length > 0 && this.gemini)` falls
  // through and variation thumbnails never get generated.
  const orchestrator = new AuditOrchestrator({
    anthropic,
    db,
    appUrl,
    claude: new ClaudeClient({ model: MODELS.funnelCrawl }),
    logger: createCrawlerLogger("audit"),
    ...(gemini ? { gemini } : {}),
  });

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

  // Mount audit routes (enqueue-only; the queue worker dispatches).
  const auditRoutes = createAuditRoutes(db, appUrl);
  app.route("/", auditRoutes);

  // Durable inbox job queue. Relays `pending` audit/roadmap jobs into
  // execution under a per-queue concurrency cap so simultaneous requests
  // can't collectively blow the LLM provider's rate/token limits. Its poll
  // loop also subsumes crash recovery: a job whose owning process died stops
  // heartbeating and gets requeued (bounded by the restart budget) — so
  // recovery is continuous, not boot-only.
  if (QUEUE.workerEnabled) {
    const queueWorker = new JobQueueWorker({ orchestrator, db, appUrl });
    queueWorker.start();
  } else {
    console.log("[cro-queue] worker disabled on this process (QUEUE_WORKER_ENABLED=false)");
  }

  // Granular CRO service routes — variation generation requires Gemini
  // (image model), the rest run on Claude. Mount only when Gemini is
  // configured to keep the variation endpoint functional; the analytical
  // endpoints would still work without it but the route bundle is
  // currently shipped together.
  if (gemini) {
    const croServices = new CroServices({ gemini, anthropic });
    const serviceRoutes = createCroServiceRoutes(croServices);
    app.route("/", serviceRoutes);
  }

  // Operator console (audit inspection + prompt overrides + replay)
  const consoleRoutes = createConsoleRoutes(db, appUrl, anthropic);
  app.route("/", consoleRoutes);

  return app;
}
