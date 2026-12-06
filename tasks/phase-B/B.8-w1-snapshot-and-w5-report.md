# B.8 — W1 client snapshot + W5 site report

> Phase: B (Testa agent workflows, PRD 008 P0.25–P4) · Status: blocked · Blocked by: B.3, B.4, PS merged
> Contracts: `docs/prds/008-contracts.md`. Tags and scoring: `docs/prds/008-taxonomy-and-scoring.md`.

## Scope

W1: pick templates from `/site/pages` (top by views + every template on a path to conversion), choose an eligible representative URL per §5a rule (≥ 20 visitors, denylist, GET only, no cookies), `crawl(mode:'pages')`, diff against the last snapshot, send `snapshot.taken`. W5: funnel + anomalies (week-over-week and same-weekday baseline, computed in code) + LLM narrative, send `site.report`.

## Done when

- Both run on a staging project; anomalies unit-tested; URL eligibility unit-tested with token/account fixtures.
- `pnpm --filter @testa-platform/agent typecheck test` green; no real LLM calls in CI.
