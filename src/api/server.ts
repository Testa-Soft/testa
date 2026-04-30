import { Hono } from "hono";
import { cors } from "hono/cors";
import { createLogger } from "../logger.js";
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
import { uiRoutes } from "./routes/ui.js";

export interface ServerDeps {
  readonly registry: WorkflowRegistry;
  readonly engine: WorkflowEngine;
  readonly webhookRouter: WebhookRouter;
  readonly claude: ClaudeClient;
  readonly croApp?: Hono;
}

export function createApp(deps: ServerDeps): Hono {
  const app = new Hono();

  const httpLog = createLogger("http");
  app.use("*", async (c, next) => {
    const start = Date.now();
    await next();
    httpLog.info(
      { method: c.req.method, path: c.req.path, status: c.res.status, duration: Date.now() - start },
      `${c.req.method} ${c.req.path} ${c.res.status} ${Date.now() - start}ms`,
    );
  });
  app.use("*", cors());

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

  // Static UI files — must be last so API routes take priority
  app.route("/", uiRoutes);

  return app;
}
