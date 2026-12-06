# B.9 — W6 recommendations + W7 roadmap

> Phase: B (Testa agent workflows, PRD 008 P0.25–P4) · Status: blocked · Blocked by: B.6, B.7, B.8
> Contracts: `docs/prds/008-contracts.md`. Tags and scoring: `docs/prds/008-taxonomy-and-scoring.md`.

## Scope

LLM proposes candidates from site report + snapshot + experiment history; code scores them per `008-taxonomy-and-scoring.md` §2 (impact from traffic, confidence from cited evidence, ease from the constrained LLM choice, feasibility from planning.ts), suppresses recently rejected duplicates, sends `recommendations.proposed`. W7 orders accepted ones into traffic capacity (no two on one page_key without a mutex group), sends `roadmap.proposed`.

## Done when

- Scoring fully unit-tested without LLM; a staging run produces a ranked list with evidence on every confidence point.
- `pnpm --filter @testa-platform/agent typecheck test` green; no real LLM calls in CI.
