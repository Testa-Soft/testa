# B.5 — W3 data quality (agent side)

> Phase: B (Testa agent workflows, PRD 008 P0.25–P4) · Status: blocked · Blocked by: B.4, DQ merged
> Contracts: `docs/prds/008-contracts.md`. Tags and scoring: `docs/prds/008-taxonomy-and-scoring.md`.

## Scope

Fetch `DataQualityResult` from the collector, ask the LLM for a one-paragraph explanation + suggested fix for each non-pass check (numbers passed in, never generated), send `data_quality.checked`. Skip the LLM when every check passes.

## Done when

- Live run against staging collector for each staging experiment; webhook payload matches contract.
- `pnpm --filter @testa-platform/agent typecheck test` green; no real LLM calls in CI.
