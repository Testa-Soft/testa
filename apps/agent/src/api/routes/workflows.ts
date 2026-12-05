import { Hono } from "hono";
import type { WorkflowRegistry } from "../../workflows/registry.js";
import type { WorkflowEngine } from "../../core/workflow-engine.js";
import { handleApiError } from "../middleware/error-handler.js";
import type { FunnelCrawlOutput } from "../../workflows/funnel-crawl/schemas.js";
import {
  buildWebhookPayload,
  fireCrawlWebhook,
} from "../../workflows/funnel-crawl/webhook.js";
import { resolveRunId } from "../../workflows/funnel-crawl/storage/screenshot-store.js";

export function createWorkflowRoutes(
  registry: WorkflowRegistry,
  engine: WorkflowEngine,
): Hono {
  const app = new Hono();

  /** List all registered workflows */
  app.get("/workflows", (c) => {
    const workflows = registry.list().map((w) => ({
      name: w.name,
      description: w.description,
      steps: [...w.steps.values()].map((s) => ({
        id: s.id,
        name: s.name,
        dependencies: s.dependencies,
      })),
      layers: w.layers,
    }));
    return c.json({ workflows });
  });

  /** Run a workflow by name */
  app.post("/workflows/:name/run", async (c) => {
    const name = c.req.param("name");
    const workflow = registry.get(name);

    if (!workflow) {
      return c.json({ error: `Workflow "${name}" not found` }, 404);
    }

    try {
      const params = await c.req.json();

      // ── Resolve human-readable name → runId for funnel-crawl ──
      const isFunnelCrawl = name === "funnel-crawl";
      let resolvedParams = params;

      if (isFunnelCrawl && !params.runId) {
        const runId = await resolveRunId({
          name: typeof params.name === "string" ? params.name : undefined,
          fallbackId: crypto.randomUUID(),
        });
        resolvedParams = { ...params, runId };
      }

      // ── Async webhook mode ──
      // When funnel-crawl is triggered with webhookUrl, return immediately
      // and fire the webhook on completion (matches old testa-funnel-crawler).
      const webhookUrl =
        typeof resolvedParams.webhookUrl === "string"
          ? resolvedParams.webhookUrl
          : undefined;
      const webhookSecret =
        typeof resolvedParams.webhookSecret === "string"
          ? resolvedParams.webhookSecret
          : undefined;

      if (isFunnelCrawl && webhookUrl) {
        const runId = resolvedParams.runId as string;

        // Derive base URL from request or env
        const baseUrl =
          process.env["BASE_URL"] ?? new URL(c.req.url).origin;

        // Fire-and-forget: run workflow in background, POST webhook when done
        void (async () => {
          try {
            const result = await engine.run(workflow, resolvedParams);

            if (result.status === "completed") {
              const output = result.results.get("write-manifest")
                ?.output as FunnelCrawlOutput | undefined;

              if (output) {
                const payload = buildWebhookPayload(output, baseUrl);
                await fireCrawlWebhook({ webhookUrl, webhookSecret, payload });
              } else {
                console.error(
                  `[webhook] Crawl completed but write-manifest produced no output (runId=${runId})`,
                );
              }
            } else {
              console.error(
                `[webhook] Crawl failed: ${result.error ?? "unknown"} (runId=${runId})`,
              );
            }
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            console.error(
              `[webhook] Background run failed: ${msg} (runId=${runId})`,
            );
          }
        })();

        return c.json({ runId, status: "accepted" });
      }

      // ── Synchronous mode (default) ──
      const result = await engine.run(workflow, resolvedParams);
      return c.json({
        runId: result.runId,
        status: result.status,
        durationMs: result.durationMs,
        error: result.error,
        results: Object.fromEntries(result.results),
      });
    } catch (err) {
      return handleApiError(err, c);
    }
  });

  return app;
}
