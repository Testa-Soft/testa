# Testa Agent

Multi-workflow AI agent framework powered by Claude. Define deterministic DAG workflows in TypeScript, run them via CLI or REST API, trigger them from webhooks.

> **Before changing anything: read [docs/architecture-invariants.md](./docs/architecture-invariants.md).**
>
> If you want to improve audit output (tone, length, what gets reported), iterate **prompts in the operator console UI** at `http://localhost:3005/console/`, not in source. Console edits are saved as DB overrides and apply immediately, with no rebuild and no risk of breaking the audit pipeline. Source-level prompt edits are also OK but should match the patterns documented in `docs/architecture-invariants.md`.
>
> Architectural surface (provider routing, retry/caching, orchestrator state machine, crawler core, schemas) is load-bearing. Don't change those without review.

## Quick Reference

```bash
pnpm build                                            # Compile TypeScript
pnpm test                                             # Run all tests (vitest)
pnpm lint                                             # Type-check without emitting
npx tsx src/index.ts list                              # List registered workflows
npx tsx src/index.ts run echo -p '{"message":"hi"}'   # Run a workflow
npx tsx src/index.ts serve -p 3000                    # Start API server
```

> **Note:** `pnpm dev:cli` and `pnpm dev:serve` are blocked by a pre-tool hook. Always use `npx tsx src/index.ts` directly.

## Tech Stack

| Layer | Tech |
|-------|------|
| Runtime | Node.js + TypeScript (strict mode, TS 6.x) |
| AI | `@anthropic-ai/sdk` (direct, no wrappers) |
| Validation | `zod` v4 — use `z.toJSONSchema(schema)` for JSON Schema conversion |
| CLI | `commander` |
| API | `hono` + `@hono/node-server` |
| MCP | `@modelcontextprotocol/sdk` |
| Testing | `vitest` |
| Package manager | `pnpm` |

## Architecture Overview

```
              CLI                    REST API                 Webhooks
               │                       │                        │
               └───────────┬───────────┘                        │
                           │                                    │
                    WorkflowRegistry ◄──────── WebhookRouter ◄──┘
                           │                   (matches events to workflows)
                           ▼
                    WorkflowEngine
                    (DAG executor)
                           │
              ┌────────────┼────────────┐
              ▼            ▼            ▼
          Layer 0      Layer 1      Layer 2
         (parallel)   (parallel)   (parallel)
          ├─ Step A    └─ Step C    └─ Step D
          └─ Step B      (depends     (depends
                          on A+B)      on C)
```

**Key concepts:**
- **Workflow** — A validated DAG of steps with computed execution layers
- **WorkflowStep** — Atomic unit of work with typed input/output schemas, dependencies, and an `execute()` method
- **AgentContext** — Immutable shared state that flows through steps. Every step result produces a new context via `withStepResult()` — never mutate
- **WorkflowEngine** — Executes layers sequentially, steps within a layer in parallel (bounded concurrency via semaphore)
- **ToolRegistry** — Unified registry for both plugin tools and MCP server tools. Converts to Claude API format via `toClaudeFormat()`

## Project Structure

```
src/
├── core/                    # Workflow engine (framework heart)
│   ├── types.ts             # WorkflowStep, Workflow, AgentContext, StepResult interfaces
│   ├── agent-context.ts     # Immutable context — createAgentContext(), withStepResult()
│   ├── workflow-builder.ts  # Fluent DSL — .step().step().build()
│   ├── workflow-engine.ts   # DAG executor — parallel layers, retry, concurrency
│   ├── dag.ts               # Cycle detection (DFS) + topological sort (Kahn's algorithm)
│   └── errors.ts            # WorkflowError, StepError, ToolError, ValidationError, AiError
│
├── ai/                      # Claude AI integration
│   ├── claude-client.ts     # SDK wrapper — tool-calling loop, completeStructured<T>()
│   ├── ai-step.ts           # createAiStep() — factory for single-shot AI workflow steps
│   └── prompt-template.ts   # {{variable}} template rendering
│
├── tools/                   # Plugin + MCP hybrid tool system
│   ├── tool-types.ts        # Tool interface + ToolDefinition
│   ├── tool-registry.ts     # ToolRegistry — register, lookup, toClaudeFormat()
│   ├── plugin-adapter.ts    # createPluginTool() — wraps TS functions as Tools
│   └── mcp-adapter.ts       # createMcpTools() — wraps MCP server tools as Tools
│
├── webhooks/                # Webhook ingestion
│   ├── webhook-router.ts    # Routes events to workflows via WebhookTrigger matchers
│   ├── github-handler.ts    # GitHub webhook parsing + HMAC-SHA256 verification
│   ├── slack-handler.ts     # Slack webhook parsing + signature verification
│   └── generic-handler.ts   # Generic JSON webhook handler
│
├── api/                     # REST API (Hono)
│   ├── server.ts            # App setup + middleware
│   └── routes/
│       ├── health.ts        # GET /health
│       ├── workflows.ts     # GET /workflows, POST /workflows/:name/run
│       └── webhooks.ts      # POST /webhooks/:source
│
├── cli/                     # CLI (Commander)
│   ├── index.ts             # CLI setup
│   └── commands/
│       ├── run.ts           # testa run <workflow> -p '{...}'
│       ├── list.ts          # testa list
│       └── serve.ts         # testa serve -p 3000
│
├── workflows/               # Domain workflows live here
│   ├── registry.ts          # WorkflowRegistry class
│   └── echo.ts              # Demo workflow (echo + uppercase → merge)
│
└── index.ts                 # Bootstrap — registers workflows, starts CLI/API
```

## How to Build a New Workflow

This is the main task. The framework handles execution, parallelism, retries, and API exposure. You provide the domain logic.

### Step 1: Create a directory for your workflow

```
src/workflows/my-workflow/
├── schemas.ts       # Zod schemas for inputs and outputs
├── steps/           # Individual step definitions
│   ├── analyze.ts
│   ├── research.ts
│   └── merge.ts
├── tools.ts         # Custom tools for this workflow (optional)
└── index.ts         # WorkflowBuilder definition + export
```

### Step 2: Define your schemas

Every step has typed input and output. Define them with Zod v4.

```typescript
// src/workflows/my-workflow/schemas.ts
import { z } from "zod";

// Workflow-level input (what the user provides)
export const MyWorkflowInputSchema = z.object({
  url: z.string().url(),
  options: z.object({
    depth: z.number().default(1),
  }).optional(),
});

// Per-step output schemas
export const AnalysisResultSchema = z.object({
  findings: z.array(z.string()),
  score: z.number().min(0).max(100),
  summary: z.string(),
});

export const ResearchResultSchema = z.object({
  sources: z.array(z.object({
    title: z.string(),
    url: z.string(),
    relevance: z.string(),
  })),
  insights: z.array(z.string()),
});

export const FinalReportSchema = z.object({
  analysis: AnalysisResultSchema,
  research: ResearchResultSchema,
  recommendations: z.array(z.string()),
});
```

### Step 3: Define your steps

There are three ways to create steps:

#### Option A: Plain TypeScript step (deterministic, no AI)

For steps that don't need Claude — data transformations, API calls, merging results.

```typescript
// src/workflows/my-workflow/steps/merge.ts
import { z } from "zod";
import type { WorkflowStep } from "../../../core/types.js";
import {
  AnalysisResultSchema,
  ResearchResultSchema,
  FinalReportSchema,
} from "../schemas.js";

export const mergeStep: WorkflowStep = {
  id: "merge",
  name: "Merge Results",
  dependencies: ["analyze", "research"],  // Waits for both to complete
  inputSchema: z.record(z.string(), z.unknown()),
  outputSchema: FinalReportSchema,

  async execute(_input, context) {
    // Access outputs from dependency steps
    const analysis = context.getStepOutput<z.infer<typeof AnalysisResultSchema>>("analyze");
    const research = context.getStepOutput<z.infer<typeof ResearchResultSchema>>("research");

    return {
      analysis: analysis!,
      research: research!,
      recommendations: [
        // Your merge logic here
      ],
    };
  },
};
```

#### Option B: AI step via `createAiStep()` (single-shot Claude call)

For steps where Claude analyzes input and returns structured output in one call. No tool use, no multi-turn — just prompt in, JSON out.

```typescript
// src/workflows/my-workflow/steps/analyze.ts
import { createAiStep } from "../../../ai/ai-step.js";
import type { ClaudeClient } from "../../../ai/claude-client.js";
import { MyWorkflowInputSchema, AnalysisResultSchema } from "../schemas.js";

export function createAnalyzeStep(claude: ClaudeClient) {
  return createAiStep(claude, {
    id: "analyze",
    name: "Analyze Website",
    dependencies: [],
    inputSchema: MyWorkflowInputSchema,
    outputSchema: AnalysisResultSchema,

    systemPrompt: `You are a senior UX analyst. You evaluate websites for usability,
accessibility, and conversion optimization. Be specific and actionable.`,

    promptTemplate: `Analyze the website at {{url}} for UX issues.

Focus on:
- Navigation clarity and information architecture
- Call-to-action visibility and persuasiveness
- Trust signals and social proof
- Mobile responsiveness concerns
- Page load and performance indicators

Return your analysis as structured JSON.`,

    // Transform step input into template variables
    buildVariables: (input) => ({
      url: input.url,
    }),
  });
}
```

#### Option C: AI step with tools (coming soon — `createAgentLoopStep()`)

For steps where Claude needs to use tools iteratively — web search, API calls, file reading — before reaching a conclusion. Claude drives the loop autonomously.

```typescript
// NOT YET IMPLEMENTED — planned
import { createAgentLoopStep } from "../../../ai/agent-loop-step.js";

export function createResearchStep(claude: ClaudeClient, tools: ToolRegistry) {
  return createAgentLoopStep(claude, {
    id: "research",
    name: "Deep Research",
    dependencies: [],
    inputSchema: MyWorkflowInputSchema,
    outputSchema: ResearchResultSchema,
    tools,              // Claude can use these tools during the loop
    maxRounds: 15,      // Max tool-calling iterations
    systemPrompt: "You are a market researcher...",
    promptTemplate: "Research competitors of {{url}}...",
  });
}
```

#### Option D: Subprocess step (coming soon — `createSubprocessStep()`)

For steps that run external commands — Docker containers, Python scripts, shell commands.

```typescript
// NOT YET IMPLEMENTED — planned
import { createSubprocessStep } from "../../../core/subprocess-step.js";

export const cloneRepoStep = createSubprocessStep({
  id: "clone-repo",
  name: "Clone Repository",
  command: "git",
  args: (input) => ["clone", "--depth", "1", input.repoUrl, "/tmp/work"],
  timeout: 30_000,
  parseOutput: (stdout) => ({ path: "/tmp/work", log: stdout }),
});
```

#### Option E: Claude Code step (coming soon — `createClaudeCodeStep()`)

For steps that run a full Claude Code CLI session — coding, debugging, opening MRs.

```typescript
// NOT YET IMPLEMENTED — planned
import { createClaudeCodeStep } from "../../../ai/claude-code-step.js";

export const fixBugStep = createClaudeCodeStep({
  id: "fix-bug",
  name: "Fix Bug with Claude Code",
  workingDir: "/tmp/work",
  promptTemplate: "Fix the bug described in this issue: {{issueBody}}",
  maxTurns: 30,
  allowedTools: ["Read", "Write", "Edit", "Bash", "Glob", "Grep"],
  timeout: 600_000,  // 10 minutes
});
```

### Step 4: Wire steps into a workflow

Use `WorkflowBuilder` to compose steps into a DAG. The builder validates dependencies and computes parallel execution layers automatically.

```typescript
// src/workflows/my-workflow/index.ts
import { WorkflowBuilder } from "../../core/workflow-builder.js";
import { ClaudeClient } from "../../ai/claude-client.js";
import { MyWorkflowInputSchema } from "./schemas.js";
import { createAnalyzeStep } from "./steps/analyze.js";
import { createResearchStep } from "./steps/research.js";
import { mergeStep } from "./steps/merge.js";

export function buildMyWorkflow(claude: ClaudeClient) {
  return new WorkflowBuilder("my-workflow")
    .description("Analyzes and researches a website, then merges results")
    .input(MyWorkflowInputSchema)
    .step(createAnalyzeStep(claude))    // Layer 0 (parallel)
    .step(createResearchStep(claude))   // Layer 0 (parallel)
    .step(mergeStep)                    // Layer 1 (depends on both)
    .build();
}
```

**What happens at `.build()`:**
1. Validates all dependency references point to existing steps
2. Runs cycle detection (DFS) — throws `DagValidationError` if cycles found
3. Computes execution layers via Kahn's algorithm
4. Returns an immutable `Workflow` object

### Step 5: Register your workflow

Add your workflow to `src/index.ts` so it's available via CLI and API.

```typescript
// src/index.ts
import { buildMyWorkflow } from "./workflows/my-workflow/index.js";
import { ClaudeClient } from "./ai/claude-client.js";

const claude = new ClaudeClient();
registry.register(buildMyWorkflow(claude));
```

### Step 6: Run it

```bash
# Via CLI
npx tsx src/index.ts run my-workflow -p '{"url":"https://example.com"}'

# Via API
curl -X POST http://localhost:3000/workflows/my-workflow/run \
  -H "Content-Type: application/json" \
  -d '{"url":"https://example.com"}'
```

## How to Create Custom Tools

Tools are functions that Claude can call during AI steps. They implement a unified interface and are registered in a `ToolRegistry`.

### Plugin tools (TypeScript functions)

```typescript
import { z } from "zod";
import { createPluginTool } from "../tools/plugin-adapter.js";

export const screenshotTool = createPluginTool({
  name: "take_screenshot",
  description: "Captures a screenshot of a webpage and returns the image URL",
  inputSchema: z.object({
    url: z.string().url(),
    viewport: z.object({
      width: z.number().default(1280),
      height: z.number().default(720),
    }).optional(),
  }),
  async execute(input) {
    // Your implementation here
    const imageUrl = await captureScreenshot(input.url, input.viewport);
    return { imageUrl };
  },
});
```

### Register tools in a registry

```typescript
import { ToolRegistry } from "../tools/tool-registry.js";

const tools = new ToolRegistry();
tools.register(screenshotTool);
tools.register(anotherTool);

// Pass to AI steps that need them
const step = createAiStep(claude, {
  // ...
  completionOptions: { tools },
});
```

### MCP server tools

To connect external MCP servers, use `createMcpTools()`:

```typescript
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { createMcpTools } from "../tools/mcp-adapter.js";

const mcpClient = new Client(/* transport config */);
const mcpTools = await createMcpTools(mcpClient);
tools.registerAll(mcpTools);
```

## How to Add Webhook Triggers

Webhook triggers map incoming events (GitHub, Slack, generic) to workflow runs.

```typescript
// src/index.ts
webhookRouter.addTrigger({
  source: "github",
  match: (event) => {
    if (event.source !== "github") return null;
    // Trigger "coding-agent" workflow when a labeled issue is opened
    if (event.event === "issues" && event.action === "opened") {
      const labels = (event.payload["labels"] as any[]) ?? [];
      if (labels.some((l) => l.name === "agent")) return "coding-agent";
    }
    return null;
  },
  toParams: (event) => ({
    issueNumber: (event.payload as any).issue.number,
    issueBody: (event.payload as any).issue.body,
    repoUrl: (event.payload as any).repository.clone_url,
  }),
});
```

## How the Engine Executes a Workflow

Understanding this helps you design step dependencies correctly.

1. **Input validation** — Workflow's `inputSchema` validates the params
2. **Layer-by-layer execution** — Layers are computed at build time via topological sort
3. **Within each layer** — All steps run in parallel (bounded by `maxConcurrency`, default 10)
4. **Step input resolution:**
   - Steps with no dependencies receive `context.params` (the original workflow input)
   - Steps with dependencies receive a merged object: `{ depId1: output1, depId2: output2 }`
   - Steps can also read any prior result via `context.getStepOutput<T>(stepId)`
5. **Error handling:**
   - If a step fails and `continueOnFailure` is false (default), the workflow halts
   - If `continueOnFailure` is true, dependent steps are skipped but other branches continue
   - Steps can specify `retries: N` for automatic retry on failure
6. **Result accumulation** — Each step result is added to an immutable `AgentContext` via `withStepResult()`

## Coding Conventions

These are enforced across the codebase. Follow them in all new code.

### Immutability

Always create new objects. Never mutate existing ones.

```typescript
// CORRECT — returns new context
const next = context.withStepResult(stepId, result);

// WRONG — would mutate in place (this pattern doesn't exist, don't create it)
context.results.set(stepId, result);
```

### File organization

- 200-400 lines typical, 800 max
- One concept per file — don't mix step definitions with schemas
- Organize by feature/domain: `src/workflows/cro/`, not `src/steps/`

### Error handling

- Use the typed error hierarchy: `StepError`, `ToolError`, `ValidationError`, `AiError`
- Validate inputs at boundaries with Zod schemas
- Never silently swallow errors

### Zod v4

This project uses Zod v4. Key differences from v3:

```typescript
// JSON Schema conversion (for Claude tool definitions)
import { z } from "zod";
z.toJSONSchema(schema);  // v4 — CORRECT
// zodToJsonSchema(schema);  // v3 — DO NOT USE
```

### TypeScript

- Strict mode is enabled (`strict: true`, `noUncheckedIndexedAccess: true`)
- Prefix unused parameters with `_` (e.g., `_input`)
- Use `readonly` on all interface properties
- ESM modules — all imports use `.js` extensions

## Environment Variables

Copy `.env.example` to `.env` and fill in:

```
ANTHROPIC_API_KEY=sk-ant-...        # Required for AI steps
PORT=3000                            # API server port
GITHUB_WEBHOOK_SECRET=               # For GitHub webhook signature verification
SLACK_SIGNING_SECRET=                # For Slack webhook signature verification
```

## CRO LLM Provider & Models

All CRO model IDs live in `src/config.ts` (`MODELS` / `FALLBACK`), never
hardcoded at call sites. Two provider paths:

- **Default — Claude.** The CRO analytical pipeline (idea-gen, roadmap,
  analysis/iterate/outcome) runs on Claude Haiku/Sonnet via Bedrock.
- **`CRO_PROVIDER=gemini`** — short-circuits `generateWithClaude`
  (`src/cro/shared/claude-cro.ts`) to Gemini-via-Vertex for *every* CRO
  analytical call. Same prompts, schemas, and image payloads — just a
  different model behind the contract. Set the Fly secret to flip it in
  prod. `CRO_LLM_PROVIDER` is an accepted alias (set ONE).

**Gemini models** (only consumed when `CRO_PROVIDER=gemini`):

| Knob | Default | Used for |
|------|---------|----------|
| `MODEL_GEMINI_IDEAGEN` | `gemini-3.5-flash` | idea generation (synthesis) |
| `MODEL_GEMINI_ROADMAP` | `gemini-3.5-flash` | roadmap pipeline |
| `MODEL_GEMINI_FALLBACK` | `gemini-3.5-flash` | analysis/iterate/outcome + cross-provider fallback |
| `MODEL_GEMINI_BACKUP` | `gemini-3-flash-preview` | auto-retry when the primary model call fails |

`generateWithGeminiVertex` tries the primary model, then retries the whole
call once on `MODEL_GEMINI_BACKUP` if it fails outright.

**Gemini auth modes** (`src/cro/shared/gemini.ts`, precedence top-down):

1. **`vertex-sa`** — full Vertex AI (service account / ADC). The ONLY mode
   that reaches the complete Model Garden (e.g. `gemini-3.1-pro`) and lets
   you pin a region. Selected when `GOOGLE_VERTEX_PROJECT` is set; auth via
   `GOOGLE_APPLICATION_CREDENTIALS` (key file) or `GOOGLE_VERTEX_SA_JSON`
   (base64 secret decoded to a temp file at boot, for Fly). SA keys live in
   `secrets/` (gitignored + dockerignored).
2. **`vertex`** — Vertex AI Express Mode via `GEMINI_VERTEX_API_KEY`
   (`AQ.…`). Curated model catalog, no region control. `gemini-3.5-flash`
   is available here; `gemini-3.1-flash`/`*-pro` are NOT (need `vertex-sa`).
3. **`direct`** — public Gemini API via `GEMINI_API_KEY_NEW`.

## Testing

Tests live in `tests/` mirroring the `src/` structure. Run with:

```bash
pnpm test              # Run all tests once
pnpm test -- --watch   # Watch mode
```

When writing tests for workflow steps:
- Test deterministic steps directly by calling `execute()` with mock context
- Test AI steps by mocking `ClaudeClient` — don't make real API calls in tests
- Use `createAgentContext()` to build test contexts with pre-populated step results

```typescript
import { createAgentContext } from "../../src/core/agent-context.js";

const context = createAgentContext({
  runId: "test-run",
  workflowName: "test",
  params: { url: "https://example.com" },
}).withStepResult("prior-step", {
  stepId: "prior-step",
  status: "completed",
  output: { data: "from previous step" },
  startedAt: new Date(),
});
```

## API Endpoints

| Method | Path | Description |
|--------|------|-------------|
| GET | `/health` | Health check with uptime |
| GET | `/workflows` | List all registered workflows with their steps and layers |
| POST | `/workflows/:name/run` | Run a workflow. Body = workflow params as JSON |
| POST | `/webhooks/:source` | Receive webhook (`github`, `slack`, `generic`) |
| GET | `/screenshots/:runId/manifest.json` | Crawl manifest listing all captured pages and sections |
| GET | `/screenshots/:runId/pages/:pageSlug/full.jpg` | Full-page screenshot for a crawled page |
| GET | `/screenshots/:runId/pages/:pageSlug/sections/:sectionSlug.jpg` | Per-section screenshot for a crawled page |

## Implemented Workflows

### Funnel Crawl (`src/workflows/funnel-crawl/`)

Autonomously crawls a multi-step web funnel (quiz, checkout, signup) using Playwright + Claude Haiku, captures a full-page JPEG of every distinct page state, and **additionally** detects logical DOM sections on each page and captures a screenshot of each section individually.

```
  POST /workflows/funnel-crawl/run { startUrl, maxDepth, ... }
       │
       ▼
  ┌────────────────┐    ┌─────────────────┐
  │ crawl-funnel   │──→ │ write-manifest  │──→ FunnelCrawlOutput
  │ (Playwright +  │    │ (manifest.json  │
  │  LLM loop)     │    │  on disk)       │
  └────────────────┘    └─────────────────┘
```

- **crawl-funnel** — monolithic step that launches headless Chromium, drives the full analysis loop (LLM-picked fills/advances/branches, cycle detection, re-consult on dead ends), and writes full-page + per-section JPEGs to `./storage/screenshots/{runId}/...`
- **write-manifest** — serializes `manifest.json` alongside the screenshots and produces the final step output with stable API URLs

**Screenshot addressing** — every screenshot has a descriptive, stable API URL:

```
/screenshots/{runId}/manifest.json
/screenshots/{runId}/pages/{seq}-{pageSlug}/full.jpg
/screenshots/{runId}/pages/{seq}-{pageSlug}/sections/{seq}-{sectionSlug}.jpg
```

This is designed so that a downstream test-generation app can reference "the hero section of page 3" and fetch the exact screenshot back via HTTP.

**Environment** — set `ANTHROPIC_API_KEY`, optionally override `FUNNEL_CRAWL_MODEL` (defaults to `claude-haiku-4-5-20251001`) and `SCREENSHOT_ROOT` (defaults to `./storage/screenshots`). Run `npx playwright install chromium` once before first use.

## Planned Workflows

These are the workflows to be built on this framework. Each lives in its own directory under `src/workflows/`.

### 1. CRO Specialist (`src/workflows/cro/`)

Full conversion rate optimization audit with AB test roadmap.

```
                  ┌─ heuristic (screenshot analysis) ─┐
                  ├─ market (market research)          ├─→ merge-audit ─→ ab-roadmap
  Input (URL) ──→ ├─ competition (competitor analysis) │
                  └─ analytics (GA4 data, optional)   ─┘
```

- **heuristic**: AI step — Claude analyzes page screenshots for UX/conversion issues
- **market**: AI step — Claude researches the market, trends, audience
- **competition**: AI step — Claude analyzes competitor sites
- **analytics**: AI step — processes GA4 or analytics data (uses `continueOnFailure: true` since data may be unavailable)
- **merge-audit**: Deterministic step — merges all analysis into a structured audit report
- **ab-roadmap**: AI step — Claude generates prioritized AB test recommendations from the audit

**Shared tools:** screenshot capture, web scraping, analytics API client

### 2. Coding Agent (`src/workflows/coding-agent/`)

Webhook-triggered autonomous coding workflow. Reacts to GitHub issues/PRs, Slack messages, or custom webhooks.

```
  Webhook ──→ clone-repo ──→ create-branch ──→ claude-code ──→ push + open-MR
```

- **clone-repo**: Subprocess step — `git clone` into a temp directory
- **create-branch**: Subprocess step — `git checkout -b agent/<task>`
- **claude-code**: Claude Code step — runs `claude` CLI with the task prompt, edits code, runs tests
- **push-and-mr**: Subprocess step — pushes branch and opens MR via `gh pr create`

**Triggers:** GitHub issue with `agent` label, Slack command, API call

### 3. SEO Workflows (`src/workflows/seo/`)

SEO analysis and optimization workflows. Multiple sub-workflows possible:

- **Technical SEO audit** — crawl data analysis, meta tags, structured data, Core Web Vitals, indexability
- **Content optimization** — keyword research, content gap analysis, on-page recommendations
- **Link analysis** — backlink profile, internal linking structure, anchor text distribution

These workflows will consume output from the crawler (see below).

### 4. Crawler (`src/workflows/crawler/` or external integration)

Web crawler that exists as a separate repository. Will be integrated into this framework as a tool or subprocess step that other workflows depend on.

**Integration approach — pick one when implementing:**

| Option | How it works | When to use |
|--------|-------------|-------------|
| **Subprocess step** | `createSubprocessStep()` calls the crawler binary/Docker image, passes URL + config, gets crawl results as JSON output | Crawler is a standalone CLI tool |
| **Plugin tool** | Import crawler as an npm package, wrap with `createPluginTool()` | Crawler is published as a package or lives in a monorepo |
| **MCP server** | Crawler runs as an MCP server, connect via `createMcpTools()` | Crawler needs to run as a long-lived service |
| **API tool** | Plugin tool that calls the crawler's REST API | Crawler already has an HTTP API |

**Workflow dependency pattern** — the crawler feeds into other workflows:

```
  CRO workflow:   crawl-site ──→ heuristic + competition + ...
  SEO workflow:   crawl-site ──→ technical-audit + content-analysis + ...
```

The crawler step should be reusable across workflows. Define it once in a shared location (e.g., `src/tools/crawler.ts` or `src/workflows/shared/crawl-step.ts`) and import it into any workflow that needs crawl data.

### Workflow Dependency Map

```
                    ┌──────────┐
                    │ Crawler  │  (external repo, integrated as tool/step)
                    └────┬─────┘
                         │ crawl data
              ┌──────────┼──────────┐
              ▼          ▼          ▼
         ┌────────┐ ┌────────┐ ┌──────────────┐
         │  CRO   │ │  SEO   │ │ Coding Agent │
         │ Audit  │ │ Audit  │ │  (webhooks)  │
         └────────┘ └────────┘ └──────────────┘
```
