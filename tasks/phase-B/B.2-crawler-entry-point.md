# B.2 — Crawler entry point

> Phase: B (Testa agent workflows, PRD 008 P0.25–P4) · Status: blocked · Blocked by: A.5 merged
> Contracts: `docs/prds/008-contracts.md`. Tags and scoring: `docs/prds/008-taxonomy-and-scoring.md`.

## Scope

Put the funnel crawler behind one function used by both the lead audit and client workflows:

```ts
crawl(input: { url: string; mode: 'discover' | 'pages'; pages?: string[]; devices: ('desktop'|'mobile')[]; subject: { kind: 'lead'|'project'; id: string } }, opts): Promise<Snapshot>
```

`discover` = today's heuristic crawl (leads). `pages` = visit exactly the given URLs (clients, chosen from the site model). `Snapshot` = pages with url, page_type, screenshots (storage keys), DOM/text digest, observations. The audit orchestrator calls `crawl(..., mode: 'discover')`; behaviour and webhook payloads unchanged (compare against `tasks/phase-A/baseline/`).

Agent browser identifies itself: UA suffix `TestaAgent/1.0` and header `X-Testa-Agent: 1`; add the UA to the edge bot filter (separate small commit in `apps/edge`) so its visits never count.

## Done when

- Audit tests green with the same counts; a `pages`-mode test crawls fixture pages; edge bot-filter test covers the agent UA.
- `pnpm --filter @testa-platform/agent typecheck test` green; no real LLM calls in CI.
