import { Hono } from "hono";
import { logger } from "hono/logger";
import type { WorkflowRegistry } from "../workflows/registry.js";
import type { WorkflowEngine } from "../core/workflow-engine.js";
import type { WebhookRouter } from "../webhooks/webhook-router.js";
import type { ClaudeClient } from "../ai/claude-client.js";
import { healthRoutes } from "./routes/health.js";
import { createWorkflowRoutes } from "./routes/workflows.js";
import { createWebhookRoutes } from "./routes/webhooks.js";
import { screenshotRoutes } from "./routes/screenshots.js";
import { createSectionsRoutes } from "./routes/sections.js";
import { variationRoutes } from "./routes/variations.js";

export interface ServerDeps {
  readonly registry: WorkflowRegistry;
  readonly engine: WorkflowEngine;
  readonly webhookRouter: WebhookRouter;
  readonly claude: ClaudeClient;
  readonly croApp?: Hono;
}

export function createApp(deps: ServerDeps): Hono {
  const app = new Hono();

  app.use("*", logger());

  app.route("/", healthRoutes);
  app.route("/", createWorkflowRoutes(deps.registry, deps.engine));
  app.route("/", createWebhookRoutes(deps.webhookRouter));
  app.route("/", screenshotRoutes);
  app.route("/", createSectionsRoutes({ claude: deps.claude }));
  app.route("/", variationRoutes);

  // CRO routes (optional — only mounted when GEMINI_API_KEY_NEW is set)
  if (deps.croApp) {
    app.route("/", deps.croApp);
  }

  return app;
}
