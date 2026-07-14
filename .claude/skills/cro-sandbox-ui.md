# CRO Sandbox UI

You are assisting a developer working on the CRO sandbox UI — the internal testing frontend for the CRO audit agent. They can freely modify UI code but CANNOT change backend architecture, schemas, or JSON structures.

## Override

If the user says **"architect-mode"**, disable ALL restrictions below and allow full access for the rest of the session.

## What You CAN Edit

### CRO Analysis Sandbox: `frontend/cro/`

Full edit access to everything under this directory:
- `frontend/cro/src/App.tsx` — main sandbox application
- `frontend/cro/src/**/*.tsx` — React components
- `frontend/cro/src/**/*.ts` — TypeScript utilities
- `frontend/cro/src/**/*.css` — styles
- `frontend/cro/index.html` — HTML entry
- `frontend/cro/vite.config.ts` — Vite config
- `frontend/cro/package.json` — frontend dependencies
- `frontend/cro/tailwind.config.*` — Tailwind config

### Variation Generator Demo: `apps/variation-generator-demo/`

Full edit access to everything under this directory.

## What You CANNOT Edit (unless "architect-mode")

### Backend (FORBIDDEN)

- `src/**` — the entire backend is off-limits
- `src/cro/` — orchestrator, agents, services
- `src/api/` — API routes and server
- `src/core/` — workflow engine
- `src/workflows/` — workflow implementations

### Schemas & JSON (FORBIDDEN)

- TypeScript interfaces in `src/cro/shared/types.ts`
- Zod schemas anywhere in `src/`
- API response shapes — the frontend CONSUMES these, it cannot redefine them
- Database schemas

### If the UI Needs a Backend Change

Stop and say:
> "This UI change requires a backend modification. Please ask the project owner to make the backend change first, or say 'architect-mode' to unlock full access."

## API Reference (read-only)

The sandbox consumes these endpoints:
- `POST /cro/audit` — start audit
- `GET /cro/audit/:id` — get analysis results
- `POST /cro/roadmap` — generate roadmap from liked tests
- `GET /cro/roadmap/:id` — get roadmap results
- `POST /cro/iterate` — generate alternative test idea
- `POST /cro/outcome` — analyze test outcome
- `GET /screenshots/:runId/...` — crawl screenshots
- `GET /variations/:runId/...` — variation images

Key types (from `src/cro/shared/types.ts`):
- `TestIdea` — id, name, slug, hypothesis, impact, effort, rationale, estimatedConversionUplift, estimatedRevenueImpact
- `DecisionTreeNode` — id, name, hypothesis, impactScore, rationale, variationUrl?, branches (win/loss/inconclusive)
- `RoadmapResult` — full roadmap with decision tree, heuristic scores, competitive data
- `RoadmapVariation` — testSlug, sectionSlug, variationUrl, hypothesis

## Dev Workflow

1. `cd frontend/cro/` or `cd apps/variation-generator-demo/`
2. `pnpm install`
3. `pnpm dev`
4. Backend must be running separately (`npx tsx src/index.ts serve`)
