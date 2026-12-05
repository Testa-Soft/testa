# C.1 — Insights domain: tables + webhook endpoint

> Phase: C (crobot side of PRD 008, repo `~/projects/crobot`, branch from `staging`) · Status: pending · Blocked by: —
> Contracts: testa-platform `docs/prds/008-contracts.md` §3–4. Read crobot `CLAUDE.md` first; v1 behaviour must not change.

## Scope

New `App\Domain\Insights`: migrations for `agent_runs`, `experiment_insights`, `data_quality_results`, `site_reports`, `recommendations`, `roadmap_items` (PRD 008 §5c), `projects.agent_enabled` (default false). `POST /api/internal/agent/webhook` verifying `X-Testa-Agent-Signature` (`AGENT_WEBHOOK_SECRET`), idempotent on `event_id`, one handler per `type` in contract §3, failures logged not rethrown (same policy as `AuditMirror`).

## Done when

- crobot test suite green (`php artisan test` in the `crb-php` container); feature tests for each handler/listener/page.
- Pushed to crobot `staging` (auto-deploys to Forge), never `master`.
