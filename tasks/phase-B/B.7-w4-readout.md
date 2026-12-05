# B.7 — W4 result readout

> Phase: B (Testa agent workflows, PRD 008 P0.25–P4) · Status: blocked · Blocked by: B.4
> Contracts: `docs/prds/008-contracts.md`. Tags and scoring: `docs/prds/008-taxonomy-and-scoring.md`.

## Scope

Pull results from the collector stats/modeler (existing endpoints), decide the verdict in code (winner/loser/inconclusive/invalid using the modeler's probability and the DQ status; peeking flag if stopped before planned sample), LLM writes `learning` and `follow_ups` only. Store `experiment_outcome`, send `experiment.readout`.

## Done when

- Readouts for the staging experiments; verdict logic unit-tested without LLM.
- `pnpm --filter @testa-platform/agent typecheck test` green; no real LLM calls in CI.
