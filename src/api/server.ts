import { Hono } from "hono";
import { cors } from "hono/cors";
import { randomUUID } from "node:crypto";
import { createLogger } from "../logger.js";
import { metrics } from "../observability/datadog-metrics.js";
import { logEvent } from "../observability/event-log.js";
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

const HEALTHCHECK_PATHS = new Set(["/health", "/healthz"]);

export function createApp(deps: ServerDeps): Hono {
  const app = new Hono();

  const httpLog = createLogger("http");
  app.use("*", async (c, next) => {
    const start = Date.now();
    const requestId = c.req.header("x-request-id") ?? randomUUID();
    c.header("x-request-id", requestId);

    let errored: unknown = null;
    try {
      await next();
    } catch (err) {
      errored = err;
      throw err;
    } finally {
      const duration = Date.now() - start;
      const status = c.res.status;
      const path = c.req.path;
      const method = c.req.method;
      const statusClass = `${Math.floor(status / 100)}xx`;
      const isHealth = HEALTHCHECK_PATHS.has(path);

      const queryObj = c.req.query();
      const hasQuery = queryObj && Object.keys(queryObj).length > 0;
      const fields = {
        event: errored || status >= 500 ? "HTTP_REQUEST_FAILED" : "HTTP_REQUEST_COMPLETED",
        requestId,
        method,
        path,
        status,
        statusClass,
        durationMs: duration,
        ...(hasQuery ? { query: queryObj } : {}),
        ...(c.req.header("user-agent") ? { userAgent: c.req.header("user-agent") } : {}),
        ...((c.req.header("fly-client-ip") ?? c.req.header("x-forwarded-for"))
          ? { ip: c.req.header("fly-client-ip") ?? c.req.header("x-forwarded-for") }
          : {}),
        ...(errored ? { err: errored instanceof Error ? errored.message : String(errored) } : {}),
      };

      if (errored || status >= 500) {
        logEvent(httpLog, "error", fields);
      } else if (status >= 400) {
        logEvent(httpLog, "warn", fields);
      } else if (!isHealth) {
        logEvent(httpLog, "info", fields);
      } else {
        logEvent(httpLog, "debug", fields);
      }

      // Skip healthchecks in metrics — they'd dominate the volume.
      if (!isHealth) {
        metrics.distribution("http.request.duration_ms", duration, {
          method,
          status_class: statusClass,
        });
        metrics.count("http.requests", 1, {
          method,
          status_class: statusClass,
        });
      }
    }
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
