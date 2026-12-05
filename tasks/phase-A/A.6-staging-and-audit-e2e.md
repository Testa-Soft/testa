# A.6 — Staging agent and lead-audit end-to-end check

> Phase: A · Status: blocked · Blocked by: A.0, A.4, A.5

## Scope

- Create Fly app `testa-agent-staging` (own volume, own Postgres database,
  its own `CRO_AGENT_API_KEY`). Deploy it from this repo via
  `fly.staging.toml`. Staging pushes and deploys are fine without asking.
- Point crobot staging (`testa-staging.on-forge.com`) at it:
  `CRO_AGENT_BASE_URL` / `CRO_AGENT_API_KEY` in the Forge env, and the
  agent's crobot callback URL at the staging domain.
- **End-to-end gate (live, not mocked):** on staging, run the full lead
  flow (marketing-web quiz → crobot `Audit` → agent crawl → webhooks →
  results page → roadmap → paywall/checkout in test mode) for the 3 A.0
  reference sites.
- Compare against the A.0 baseline: same webhook event sequence, the same
  payload shapes crobot accepts (no `AuditMirror` errors in the logs),
  screenshot manifest URLs resolve, and the roadmap renders. LLM text will
  differ; structure must not.

## Done when

- All 3 runs complete on staging, the comparison notes are in
  `tasks/phase-A/baseline/staging-e2e.md`, and crobot staging logs show no
  webhook or mirror errors.
