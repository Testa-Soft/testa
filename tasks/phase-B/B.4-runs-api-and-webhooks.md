# B.4 — Runs API and crobot webhook client

> Phase: B (Testa agent workflows, PRD 008 P0.25–P4) · Status: blocked · Blocked by: B.1
> Contracts: `docs/prds/008-contracts.md`. Tags and scoring: `docs/prds/008-taxonomy-and-scoring.md`.

## Scope

Contract §4 `POST /api/v1/runs` (bearer `CRO_AGENT_API_KEY`) → 202 `{ run_id }`, dispatching to the workflow registry (Mastra or existing engine per B.1). Contract §3 webhook client: ULID `event_id`, HMAC `X-Testa-Agent-Signature`, retries with backoff, `run.started` / `run.finished` with cost and LLM-call counts. Collector client for `/api/v1/site/*` and `/api/v1/data-quality/*` (SERVICE_TOKEN) with typed responses from `@testa-platform/shared-types`.

## Done when

- Tests for auth, validation, signature, retry, idempotent event ids; a fake crobot receives the webhooks in an integration test.
- `pnpm --filter @testa-platform/agent typecheck test` green; no real LLM calls in CI.
