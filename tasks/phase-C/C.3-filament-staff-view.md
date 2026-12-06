# C.3 — Filament staff views

> Phase: C (crobot side of PRD 008, repo `~/projects/crobot`, branch from `staging`) · Status: pending · Blocked by: C.1
> Contracts: testa-platform `docs/prds/008-contracts.md` §3–4. Read crobot `CLAUDE.md` first; v1 behaviour must not change.

## Scope

Project "Agent" tab (site report, templates, recommendations accept/reject with reason, roadmap), experiment capture/DQ/readout panels, global Data quality list, Agent runs list. Staff-only; nothing in the public API or testa-admin.

## Done when

- crobot test suite green (`php artisan test` in the `crb-php` container); feature tests for each handler/listener/page.
- Pushed to crobot `staging` (auto-deploys to Forge), never `master`.
