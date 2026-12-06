# B.6 — W2 experiment capture

> Phase: B (Testa agent workflows, PRD 008 P0.25–P4) · Status: blocked · Blocked by: B.3, B.4
> Contracts: `docs/prds/008-contracts.md`. Tags and scoring: `docs/prds/008-taxonomy-and-scoring.md`.

## Scope

Load the experiment + variations from crobot, render control and each variation (DOM changes via `@testa-soft/dom` injected into the crawled page, or the split URL), screenshot per device, LLM writes `change_summary`, `hypothesis` (if missing) and tags from `docs/prds/008-taxonomy-and-scoring.md` §1 (zod enum), map URL rules to page_keys. Store `experiment_capture`, send `experiment.captured`.

## Done when

- Capture of at least 2 staging/demo experiments with screenshots; tagging eval set started (10 hand-tagged).
- `pnpm --filter @testa-platform/agent typecheck test` green; no real LLM calls in CI.
