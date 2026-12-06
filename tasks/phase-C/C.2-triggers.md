# C.2 — Triggers and schedulers

> Phase: C (crobot side of PRD 008, repo `~/projects/crobot`, branch from `staging`) · Status: pending · Blocked by: C.1
> Contracts: testa-platform `docs/prds/008-contracts.md` §3–4. Read crobot `CLAUDE.md` first; v1 behaviour must not change.

## Scope

`AgentClient` (reuse `CroAgentClient` config: `CRO_AGENT_BASE_URL`, `CRO_AGENT_API_KEY`) sending contract §4 run requests. Listeners/scheduler per PRD 008 §5c trigger table, all gated by `agent_enabled` and v2 via `ExperimentVersionResolver`; v1 projects only get W1/W2/W4-lite.

## Done when

- crobot test suite green (`php artisan test` in the `crb-php` container); feature tests for each handler/listener/page.
- Pushed to crobot `staging` (auto-deploys to Forge), never `master`.
