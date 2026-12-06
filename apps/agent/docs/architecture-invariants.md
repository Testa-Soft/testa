# Architecture invariants for testa-agent

This doc tells future contributors **what they should and shouldn't change** in
this repo.

## TL;DR

If you want to improve audit quality, **iterate prompts in the operator
console UI** at `http://localhost:3005/console/` — not in source. Prompts edited
there are saved to the DB and override the in-source canonical defaults at
runtime. No rebuild, no PR, no risk of breaking the audit pipeline.

If you find yourself editing files in the lists below without strong reason,
stop and ask for review.

---

## Prompt iteration is the cheap path — use the console UI

The operator console (`/console/` on the running testa-agent) lets you edit
every system prompt the agents use:

- **Visual analyst** (`observation.system`) — drives per-page CRO
  observations during crawl
- **Test synthesizer** (`synthesis.system`) — generates the final 5 test
  ideas and the `overallAssessment` summary
- **Insights aggregator** (`insights.system`) — heuristic scores + design
  system + copywriting insights
- **Roadmap / decision tree / competitive** (`roadmap.system`) — shared
  persona for roadmap composition
- **Funnel crawler** (`crawler.system`) — drives which pages get visited
  during agent-loop crawls
- A few legacy paths (analysis, iterate, outcome) — see the registry catalog

Each prompt has a stable name and a canonical fallback string. When you save an
edit in the console it goes to a DB override; the runtime reads the override
synchronously via `getPrompt(name)`. If the override is empty, the canonical
string in source is used.

**To improve audit output quality, you almost always want to:**
1. Open `/console/`
2. Pick the prompt you want to tune
3. Edit, save, kick off a fresh audit, compare
4. Iterate until happy
5. Optionally promote the override into source as the new canonical (separate PR)

That's the entire happy path. No code changes required.

---

## The prompt-shaping inputs that DO live in source (and are safe to PR)

If a console prompt edit isn't enough, you may need to touch one of these
"prompt-adjacent" files. They're safe to PR with a quick review:

| File | What it controls | Watch out for |
|---|---|---|
| `src/cro/shared/prompts.ts` | Canonical defaults for `OBSERVATION_SYSTEM_INSTRUCTION`, `SYNTHESIS_SYSTEM_INSTRUCTION`, prompt builders (`buildSynthesisPrompt`, `buildObservationPrompt`, `buildCompetitivePrompt`) | If you remove placeholders the builders inject (e.g. `{businessContext}`), downstream code breaks |
| `src/cro/console/prompt-registry.ts` | `INSIGHTS_SYSTEM_CANONICAL`, `ROADMAP_SYSTEM_CANONICAL`, registry catalog | Adding a new prompt means adding a registry entry too — don't just hardcode strings in agents |
| `src/cro/analysis/service.ts` (`ANALYSIS_SCHEMA_HINT`) | The schema hint for the test-idea + critical-fixes shape, including `overallAssessment` voice and length caps | Schema hints have huge impact on tone/length. Tighten or loosen, but keep the field names exact |
| `src/cro/roadmap/service.ts` (`TREE_STRUCTURE_SCHEMA_HINT`, `ROADMAP_SCHEMA_HINT`, `NODE_BRANCHES_SCHEMA_HINT`) | Roadmap output shapes — revenue/RPV phrasing, decision-tree branches | Same as above — wording inside `"string"` description is the leverage point |

Editing any of these is safe as long as the field names stay stable.

---

## ⚠️ Architectural surface — please ask before touching

These files implement load-bearing behavior. They've been tuned through real
incidents. Don't change them on a hunch.

### LLM provider routing & resilience
- `src/ai/anthropic-provider.ts` — Bedrock vs direct factory + Bedrock model-id translation. Routing logic that the rest of the codebase relies on.
- `src/ai/global-semaphore.ts` — process-wide cap on concurrent Anthropic calls. Prevents rate-limit cascades.
- `src/ai/fallback-router.ts` — env-gated Vertex-Gemini fallback for analytical paths.
- `src/ai/claude-client.ts` — agent-loop wrapper. Retry, prompt caching, tool-call loop. Don't change the retry/cache wiring.
- `src/observability/llm-instrument.ts` — wraps every LLM call. The semaphore gate sits here. Don't bypass.
- `src/cro/shared/call-with-retry.ts` — generic retry harness with timeout + backoff.
- `src/cro/shared/claude-cro.ts` — `generateWithClaude` (the heart of CRO LLM calls). Implements the JSON-repair recovery cascade. **Especially fragile.**

### Audit lifecycle
- `src/cro/orchestrator.ts` — audit state machine. Triggers, background tasks, decision-tree assembly, variation kickoff. The single largest file in the repo for a reason; touching it can break recovery.
- `src/cro/audit/runner.ts` — audit lifecycle (start, recover, complete).
- `src/cro/shared/recovery.ts` — boot-time recovery sweep that resumes orphaned audits after a process crash.
- `src/cro/shared/background-tasks.ts` — bg-task queue (insights-aggregator, test-synthesizer, competitive-researcher).

### Crawler core
**Read [`crawler-invariants.md` in the project memory directory] before
touching anything under `src/workflows/funnel-crawl/`.** It documents 11
hard invariants the crawler relies on and a regression log of what's been
broken historically.

- `src/workflows/funnel-crawl/crawler/heuristic-crawl-loop.ts` — the
  main crawl loop. Stagnation detection, tier 1/2 chain, terminal
  detection, branch popping. Subtle.
- `src/workflows/funnel-crawl/crawler/action-recipes.ts` + `field-matcher.ts` — recipe building + multi-field disambiguation.
- `src/workflows/funnel-crawl/dedup/dedupe-pages.ts` — visual dedup with URL guard.
- `src/workflows/funnel-crawl/steps/classify-sections-step.ts` — pinned to direct API for Haiku rate-limit reasons.

### Concurrency knobs
- `src/cro/shared/batch-analysis.ts` — Phase 1 + 2 batched analysis. Bounded concurrency via `pLimit`. Don't unbound it.
- `src/workflows/variation-generator/gemini.ts` — `generateBatch` is bounded by `VARIATION.concurrency`.

### Schemas
- Zod schemas (`src/cro/analysis/service.ts`, `src/cro/roadmap/service.ts`, `src/cro/shared/types.ts`, `src/workflows/funnel-crawl/schemas.ts`): if you add a required field, downstream callers break. If you remove one, the JSON-repair cascade can't fall back. Always make new fields optional with sane defaults.

### Configuration
- `src/config.ts` — model strings + Bedrock model-id translation + concurrency tunables. One line in here can change the model snapshot every audit uses.
- `src/observability/llm-context.ts` — AsyncLocalStorage that propagates audit/job/task context through nested LLM calls. Logging integrity depends on it.

---

## Local development checklist

Before opening a PR that touches any source file:

1. `pnpm lint` — must pass (no TypeScript errors)
2. `pnpm test` — must pass (or only fail on pre-existing `observation-repo.test.ts` DB-fixture failures)
3. If your change is **prompt-only**, you probably should have done it in the console UI instead — go back and try that first
4. If your change is in the "Prompt-shaping inputs" table, run a real audit end-to-end and read the synthesis output
5. If your change is in the "Architectural surface" list, get a code review

---

## Further reading

- Project memory: `/Users/{user}/.claude/projects/-Users-{user}-projects-testa-agent/memory/MEMORY.md`
- Crawler invariants: `crawler-invariants.md` in the same memory directory
- CRO crash recovery: `cro-crash-recovery.md` in the same memory directory
