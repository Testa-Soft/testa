#!/usr/bin/env node

// Load .env from the process cwd into process.env before any other
// import runs. Side-effect import — must be first. `dotenv/config`
// uses `override: false` by default, so shell- or Docker-injected
// env vars still win.
import "dotenv/config";

import { WorkflowEngine } from "./core/workflow-engine.js";
import { WorkflowRegistry } from "./workflows/registry.js";
import { WebhookRouter } from "./webhooks/webhook-router.js";
import { ClaudeClient } from "./ai/claude-client.js";
import { createApp } from "./api/server.js";
import { createCli } from "./cli/index.js";
import { echoWorkflow } from "./workflows/echo.js";
import { buildFunnelCrawlWorkflow } from "./workflows/funnel-crawl/index.js";
import { buildVariationGeneratorWorkflow } from "./workflows/variation-generator/index.js";
import { createCroRoutes } from "./cro/index.js";

// ─── Bootstrap ───

const registry = new WorkflowRegistry();
const engine = new WorkflowEngine({
  maxConcurrency: 10,
  onStepStart: (stepId) => console.log(`  > Starting: ${stepId}`),
  onStepComplete: (stepId, result) =>
    console.log(`  > ${result.status === "completed" ? "Done" : "Failed"}: ${stepId} (${result.durationMs ?? 0}ms)`),
});

// Claude clients
const claudeHaiku = new ClaudeClient({ model: "claude-haiku-4-5-20251001" });

const crawlModel =
  process.env["FUNNEL_CRAWL_MODEL"] ?? "claude-haiku-4-5-20251001";
const claudeCrawl = new ClaudeClient({ model: crawlModel });

// Register built-in workflows
registry.register(echoWorkflow);
registry.register(buildFunnelCrawlWorkflow({ claude: claudeCrawl }));
registry.register(buildVariationGeneratorWorkflow());

// Webhook router
const webhookRouter = new WebhookRouter(registry, engine, {
  githubSecret: process.env["GITHUB_WEBHOOK_SECRET"],
  slackSigningSecret: process.env["SLACK_SIGNING_SECRET"],
});

// Alias for API routes (Haiku for cost-efficient section search)
const claude = claudeHaiku;

// CRO module (optional — gated behind GEMINI_API_KEY_NEW)
const geminiApiKey = process.env["GEMINI_API_KEY_NEW"]?.trim().replace(/['"]/g, "");
const croApp = geminiApiKey
  ? createCroRoutes({
      geminiApiKey,
      apiKeySecret: process.env["CRO_API_KEY"] ?? "cro-secret-123",
      dbPath: process.env["CRO_DB_PATH"],
      appUrl: process.env["APP_URL"],
      anthropicApiKey: process.env["ANTHROPIC_API_KEY"],
    })
  : undefined;

if (geminiApiKey) {
  console.log("CRO module enabled (GEMINI_API_KEY_NEW detected)");
} else {
  console.log("CRO module disabled (no GEMINI_API_KEY_NEW)");
}

// API app
const app = createApp({ registry, engine, webhookRouter, claude, croApp });

// CLI
const cli = createCli(registry, engine, app);
cli.parse(process.argv);
