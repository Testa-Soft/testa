# B.3 — Agent storage: snapshots, captures, R2

> Phase: B (Testa agent workflows, PRD 008 P0.25–P4) · Status: blocked · Blocked by: B.2
> Contracts: `docs/prds/008-contracts.md`. Tags and scoring: `docs/prds/008-taxonomy-and-scoring.md`.

## Scope

Implement PRD 008 §6a in the agent's Postgres (+ pgvector) with migrations: `site_snapshot`, `snapshot_page`, `experiment_capture`, `experiment_outcome`, keyed by crobot ids. Screenshots go to R2 (S3 API; env `R2_*`), with a local-disk driver for dev/tests. Lead audits write a snapshot (`subject = lead:{auditId}`). Retention job: lead snapshots older than 6 months deleted unless linked to a project.

## Done when

- Migrations run on a clean DB; repository tests; an audit run writes a snapshot row and screenshots via the storage driver.
- `pnpm --filter @testa-platform/agent typecheck test` green; no real LLM calls in CI.
