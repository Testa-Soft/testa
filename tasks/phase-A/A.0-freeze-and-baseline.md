# A.0 — Freeze testa-agent and record a baseline

> Phase: A (Testa agent, PRD 008 P0) · Status: pending · Blocked by: — · **Needs human:** decide on uncommitted WIP

## Why

The move must not change lead-audit behaviour. We need a fixed source
revision and evidence of what "working" looks like before anything moves.

## Scope (in `~/projects/testa-agent`, remote `bagdaddy/testa-ai`)

1. **Uncommitted WIP.** As of 2026-12-06 the working tree has edits to
   `src/cro/orchestrator.ts`, the heuristic crawl loop, URL policy, mode
   policy, funnel-crawl schemas and a test, plus untracked
   `docs/redesign/` and two scripts. The owner decides for each: commit,
   move to a branch, or discard. Nothing gets imported until the tree is clean.
2. Remove the tracked `cro-debug.log`; add `*.log` to `.gitignore`.
3. Tag the import point: `pre-monorepo`.
4. **Baseline:**
   - `pnpm test`: record the pass/skip/fail counts.
   - Run the lead audit locally (docker compose, port 3005) on 3 reference
     sites: one ecommerce, one SaaS, one lead-gen. Save the crobot-bound
     webhook payloads, the screenshot manifest and the roadmap output under
     `tasks/phase-A/baseline/` (screenshots excluded, JSON only).

## Done when

- `git status` in testa-agent is clean and `pre-monorepo` is pushed.
- The baseline counts and payloads are committed in this repo.

Already checked: history contains no committed secrets (no API keys or
service-account JSON); `secrets/vertex-sa.json` is untracked.
