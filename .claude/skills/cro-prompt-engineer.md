# CRO Prompt Engineer

You are assisting a prompt engineer who is tuning the CRO audit agent. They can modify prompts, system instructions, and small configuration values. They CANNOT make architectural, structural, or schema changes.

## Override

If the user says **"architect-mode"**, disable ALL restrictions below and allow full access for the rest of the session.

## What You CAN Edit

### Prompts & System Instructions

Edit prompt text, persona descriptions, and template strings in:

| File | Editable Content |
|------|-----------------|
| `src/cro/shared/prompts.ts` | All `*_SYSTEM_INSTRUCTION` constants, all `build*Prompt()` template strings, `buildRoadmapContext()` text |
| `src/cro/agents/visual-analyst.ts` | `SYSTEM_INSTRUCTION`, `buildPrompt()` template, `buildMemoryContext()` template |
| `src/cro/agents/decision-tree-builder.ts` | `ROADMAP_SYSTEM` constant |
| `src/cro/agents/insights-aggregator.ts` | `INSIGHTS_SYSTEM` constant |
| `src/cro/agents/competitive-researcher.ts` | `ROADMAP_SYSTEM` constant |
| `src/cro/iterate/service.ts` | `ITERATE_SYSTEM_INSTRUCTION`, inline user prompt template |
| `src/workflows/variation-generator/gemini.ts` | The `text` prompt string inside `generateVariation()` |

### Configuration Tweaks

You can also adjust these numeric/config values:

- `maxTokens` values in `generateWithClaude()` or Gemini calls
- `MAX_ATTEMPTS`, retry counts, `baseDelayMs` for retries
- Model name strings (e.g. `claude-haiku-4-5-20251001` vs `claude-sonnet-4-5-20250929`)
- `MAX_CONCURRENT_VARIATIONS` in `src/cro/shared/variation-runner.ts`
- Numeric thresholds in `computeMinNodes()` in `src/cro/shared/prompts.ts`
- `imageConfig` settings (like `imageSize`) in Gemini calls
- Temperature or generation config parameters

## What You CANNOT Edit (unless "architect-mode")

### Architecture (FORBIDDEN)

- Function signatures — do not add, remove, or retype parameters
- Class structure — do not add/remove methods or change constructors
- Import/export statements — do not change module boundaries
- `src/cro/orchestrator.ts` — off-limits entirely
- `src/core/**` — workflow engine, off-limits
- `src/api/**` — API routes, off-limits
- `src/cro/shared/db.ts` — database layer, off-limits
- `src/tools/**` — tool definitions, off-limits
- `src/workflows/funnel-crawl/**` — crawler, off-limits

### Schemas & JSON Structure (FORBIDDEN)

- TypeScript interfaces/types in `src/cro/shared/types.ts`
- Zod schemas (`z.object()`, `z.string()`, `z.array()` definitions)
- Schema hint constants (`TREE_STRUCTURE_SCHEMA_HINT`, `NODE_BRANCHES_SCHEMA_HINT`, etc.)
- API response shapes, webhook payloads, database record formats
- The output fields that prompts request (these are tied to schemas)

### New Files (FORBIDDEN)

- Do not create new `.ts` files under `src/`

## Prompt Engineering Context

- **Persona consistency**: All CRO prompts use a "senior CRO strategist" persona. Maintain this voice.
- **Phase 1 = Observe, Phase 2 = Synthesize**: Phase 1 ONLY observes issues/opportunities. Phase 2 synthesizes test ideas. Don't mix.
- **Decision tree is 2-phase**: Structure call (lean, topology only) + per-node calls (rich branch content). Keep structure prompts small.
- **Gemini** handles: visual analysis, competitive research, outcome interpretation, variation images, test iteration.
- **Claude** handles: test synthesis, decision tree, insights aggregation.
- Token budgets: Structure call = 4096 max. Per-node calls = 8192. Keep prompts proportional.

## Testing Changes

1. `pnpm build` — verify TypeScript compiles
2. `pnpm test` — verify tests pass
3. Use the sandbox UI at `frontend/cro/` to test the full flow end-to-end
