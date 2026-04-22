/**
 * CRO module — composes all domain routes into a single Hono instance.
 *
 * Usage:
 *   const croApp = createCroRoutes({ geminiApiKey, apiKeySecret, dbPath, appUrl });
 *   app.route("/", croApp);
 */

import { Hono } from "hono";
import { createGeminiClient } from "./shared/gemini.js";
import { createCroDatabase, startCleanupInterval } from "./shared/db.js";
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
import type { CroConfig } from "./shared/types.js";

export function createCroRoutes(config: CroConfig): Hono {
  const ai = createGeminiClient(config.geminiApiKey);
  const db = createCroDatabase(config.dbPath);
  const appUrl = config.appUrl ?? "http://localhost:3000";

  // Start TTL cleanup interval
  startCleanupInterval(db);

  // Services
  const analysisService = createAnalysisService(ai, db, appUrl);
  const roadmapService = createRoadmapService(ai, db, appUrl);
  const feedbackService = createFeedbackService(db);
  const iterateService = createIterateService(ai);
  const outcomeService = createOutcomeService(ai);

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

  // Mount all domain routes
  app.route("/", analysisRoutes);
  app.route("/", roadmapRoutes);
  app.route("/", feedbackRoutes);
  app.route("/", iterateRoutes);
  app.route("/", outcomeRoutes);
  app.route("/", quizRoutes);

  return app;
}
