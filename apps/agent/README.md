# testa-agent

Multi-workflow AI agent framework powered by Claude. Owns the CRO audit
pipeline: crawl a funnel, classify pages, generate test ideas, build a
strategic roadmap. Runs as a CLI, a REST API, or off webhook triggers.

## Quickstart (15 minutes)

```bash
# 1. Prerequisites
node --version    # ≥ 22
pnpm --version    # 10.x (pinned by the root `packageManager`)
corepack enable   # picks the pinned pnpm automatically

# 2. Clone the monorepo + install (this app lives in apps/agent)
git clone git@github.com:Testa-Soft/testa.git testa-platform
cd testa-platform
pnpm install
cd apps/agent

# 3. Playwright (one-time, only needed for the funnel-crawl workflow)
npx playwright install chromium

# 4. Configure secrets
cp .env.example .env
# Open .env and fill in:
#   ANTHROPIC_API_KEY=sk-ant-...     (required)
#   GEMINI_API_KEY_NEW=...           (required for the CRO module)
# Optional but useful:
#   DD_API_KEY=...                   (turns on Datadog logs + metrics)
#   DD_SITE=datadoghq.eu             (or datadoghq.com / us3.datadoghq.com)

# 5. Run it
pnpm dev:cli list                    # see registered workflows
pnpm dev:cli run echo -p '{"message":"hi"}'

# 6. Or run as a server
pnpm dev:serve                       # http://localhost:3000
curl http://localhost:3000/health
```

If `pnpm dev:cli` is blocked by your local hooks (some Claude Code setups
gate `pnpm dev*` commands), run `npx tsx src/index.ts ...` instead — same
behavior, no script wrapper.

## Common workflows

### Run a CRO audit locally

```bash
# Server must be running (pnpm dev:serve)
curl -X POST http://localhost:3000/api/audit \
  -H "Content-Type: application/json" \
  -d '{"startUrl":"https://your-test-site.com"}'
# → { "auditId": "aud_2bxk7Lxp4n2K", "status": "started" }
```

Poll with `GET /api/audit/:id`. When `status: "complete"`, the response
includes `testIdeas`, `crawlAreaStats`, and a `runId` you can use to fetch
the raw crawl manifest at `/screenshots/:runId/manifest.json`.

### Inspect why an audit produced its numbers

Set `DEBUG_TOKEN=somesecret` in your environment, then:

```bash
curl "http://localhost:3000/api/audit/aud_2bxk7Lxp4n2K/debug?debug_token=somesecret"
```

Returns the classified pages, observations (with finding counts),
crawlAreaStats, and links to the manifest + transcript on disk. Read
this when the Datadog logs aren't enough to explain a weird number.
The endpoint returns 404 when `DEBUG_TOKEN` isn't set, so it's invisible
in production unless you explicitly opt in.

### Generate a roadmap from a completed audit

```bash
curl -X POST http://localhost:3000/api/audit/aud_2bxk7Lxp4n2K/roadmap \
  -H "Content-Type: application/json" \
  -d '{"likedSlugs":["test-1","test-2"]}'
# → { "auditId": "aud_2bxk7Lxp4n2K", "roadmapId": "rmp_2bxk7Lxp4n2K_1", ... }
```

### Run the test suite

```bash
pnpm test                 # vitest run, all tests once
pnpm test --watch         # watch mode
pnpm typecheck            # tsc --noEmit (was `pnpm lint` before the monorepo move)
pnpm build                # compile to dist/
```

## Environment

Copy the example env file to `.env` (in `apps/agent/`). Key groups:

| Group | Vars | Notes |
|---|---|---|
| Database | `DATABASE_URL` | **Required.** Postgres connection string. Append `?sslmode=disable` for a local plain Postgres; managed providers (Neon) need TLS, which is the default. |
| LLM providers | `ANTHROPIC_API_KEY`, `GEMINI_API_KEY_NEW`, `GEMINI_VERTEX_API_KEY`, `GOOGLE_VERTEX_*`, `LLM_PROVIDER`, `BEDROCK_REGION`, `AWS_*` | Which are needed depends on `CRO_PROVIDER`. Never put real keys in tests. |
| CRO | `CRO_API_KEY`, `CRO_PROVIDER` / `CRO_LLM_PROVIDER`, `CRO_RETENTION_HOURS`, `CRO_MAX_PAGES_DEFAULT`, `CRO_VIEWPORT_WIDTH` / `CRO_VIEWPORT_HEIGHT`, `CRO_DEDUP_HASH_THRESHOLD`, `CRO_SYNTHESIS_THINKING_BUDGET` | `CRO_API_KEY` gates the CRO API. |
| Paths | `SCREENSHOT_ROOT`, `VARIATION_ROOT`, `UI_DIST_DIR`, `CONSOLE_DIST_DIR`, `LOG_FILE` | Default to `/app/storage/...` and `/app/frontend/*/dist` in the container. |
| Observability | `DD_API_KEY`, `DD_SITE`, `DD_SERVICE`, `DD_ENV`, `DD_VERSION` | Datadog stays dormant when `DD_API_KEY` is unset. |

## Architecture in one screen

```
                                                    Webhooks (GitHub / Slack)
              CLI                  REST API                       │
               │                       │                          │
               └───────────┬───────────┘                          │
                           │                                      │
                    WorkflowRegistry ◄──────── WebhookRouter ◄────┘
                           │
                           ▼
                    WorkflowEngine                  AuditOrchestrator
                    (DAG executor)                  (CRO — bypasses
                           │                         the engine)
              ┌────────────┼────────────┐
              ▼            ▼            ▼
          Layer 0      Layer 1      Layer 2
         (parallel)   (parallel)   (parallel)
```

CRO audits don't go through `WorkflowEngine` — they're orchestrated
directly in `src/cro/orchestrator.ts` because the pipeline is
reactive-streaming (visual analysis fires per-page during the crawl,
agents trigger as soon as preconditions are met). The DAG engine is for
batch workflows where step boundaries are static — see `src/workflows/`.

For the full deep-dive, read [CLAUDE.md](./CLAUDE.md) — it covers how to
build a new workflow, custom tools, the immutable AgentContext, and the
DAG concurrency model.

## Project layout (where to look first)

| Doing this... | Look here |
|---|---|
| Adding a new workflow | `src/workflows/echo.ts` (template), `src/core/workflow-builder.ts` |
| Editing CRO pipeline behavior | `src/cro/orchestrator.ts`, `src/cro/agents/*` |
| Editing crawl-funnel behavior | `src/workflows/funnel-crawl/` (read [crawler-invariants.md](https://github.com/bagdaddy/testa-ai/blob/main/.claude-memory/crawler-invariants.md) before any change) |
| Tweaking model or threshold | `src/config.ts` (single source of truth) |
| Adding API routes | `src/api/server.ts`, `src/cro/audit/routes.ts` |
| Writing a new prompt | `src/cro/shared/prompts.ts` (CRO) or per-agent under `src/cro/agents/*` |
| Datadog observability | `src/observability/`, `src/logger.ts` |

## Audit ID format

One ID per audit, used everywhere — URL slug on the marketing site,
`runId` for the screenshot folder, the key into `analyses` and `jobs`
tables, the value tagged on every Datadog log line.

```
aud_2bxk7Lxp4n2K        ← audit ID (Stripe-style, opaque, 16 chars)
rmp_2bxk7Lxp4n2K_1      ← first roadmap derived from that audit
rmp_2bxk7Lxp4n2K_2      ← second (when you regenerate)
```

To grep an audit across the whole stack, paste the ID into Datadog Logs
Explorer search bar — it appears in the message text of every related
log line, no `@field:value` syntax required.

## Observability

When `DD_API_KEY` is set, the app ships logs and custom metrics straight
to Datadog's HTTP intake — no agent or fly-log-shipper required.

Key event names (all UPPER_SNAKE, all carry `auditId` / `runId` /
`requestId` in the message text):

```
HTTP_REQUEST_COMPLETED        AUDIT_REQUEST_RECEIVED
HTTP_REQUEST_FAILED           AUDIT_STARTED / COMPLETED / FAILED
                              AUDIT_STEP_STARTED / COMPLETED / FAILED
                              AUDIT_CRAWL_PAGE_CAPTURED
                              AUDIT_CLASSIFY_PAGE_DONE
                              AUDIT_OBSERVATION_RECORDED / FAILED
                              AUDIT_CRAWL_AREA_STATS_COMPUTED
                              ROADMAP_REQUEST_RECEIVED
                              ROADMAP_COMPLETED / FAILED
                              LLM_CALL_COMPLETED / FAILED
```

Custom metrics under `testa_agent.*`: `audit.duration_ms`,
`roadmap.duration_ms`, `step.duration_ms{step,outcome}`,
`http.request.duration_ms{method,status_class}`,
`llm.duration_ms{provider,model,op,outcome}`,
`crawl.area.{findings,pages,sections}{slug}`.

## Deploying

The app runs on Fly.io as a single machine with a volume (`testa_agent_storage`)
and a Postgres `DATABASE_URL` secret. The Docker build context is the **repo
root** (the app lives in a pnpm workspace). Always deploy from the repo root,
and always pass `--ignorefile`: flyctl otherwise reads only the root
`.dockerignore`, and the agent's local `.env`, `secrets/` and `storage/` must
never be uploaded (the root `.dockerignore` also excludes them as a second
line of defence):

```bash
# production (app: testa-agent): needs owner approval
fly deploy -c apps/agent/fly.toml --dockerfile apps/agent/Dockerfile --ignorefile apps/agent/Dockerfile.dockerignore .
# staging (app: testa-agent-staging)
fly deploy -c apps/agent/fly.staging.toml --dockerfile apps/agent/Dockerfile --ignorefile apps/agent/Dockerfile.dockerignore .

fly logs -a testa-agent
fly secrets set -a testa-agent DD_API_KEY=... DD_SITE=datadoghq.eu DD_VERSION=$(git rev-parse --short HEAD)
```

Local image: `docker build -f apps/agent/Dockerfile -t testa-agent .` from the
repo root, or `docker compose -f apps/agent/docker-compose.yml up --build`
(host port 3005).

`fly secrets set` automatically rolls a new release. No manual `fly deploy`
needed for env-only changes.

### Post-deploy check: the crawler's browser

Client crawls (`pages` mode) need the **full** Chromium build with a
cookie-free profile (the image runs `playwright install --with-deps chromium`).
It is not a boot dependency, so a broken browser does not stop the lead audit.
After every deploy run:

```bash
fly ssh console -a testa-agent -C "node dist/index.js check-browser"
# ok: cookie-free Chromium <version> launched, cookies refused   (exit 0)
# FAILED: ...                                                    (exit 1)
```

It launches the cookie-free browser, loads a page that sets a cookie, and
fails if the cookie is stored. Locally: `npx tsx src/index.ts check-browser`.

## Reference

- [CLAUDE.md](./CLAUDE.md) — long-form architecture + how to build new workflows
- `tasks/` — open work tracked as markdown
- `tests/` — vitest tests, mirroring `src/` layout
- `.env.example` — every supported env var
