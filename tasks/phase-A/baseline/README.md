# A.0 baseline (testa-agent @ `pre-monorepo`)

Source: `bagdaddy/testa-ai` tag `pre-monorepo` (commit fee42d5 on `main`).
The uncommitted WIP that existed on 2026-12-06 is preserved on branch
`wip/pre-monorepo` of the same remote; it is NOT part of the import.

## `pnpm test` (vitest 4, run in the standalone repo, 2026-12-06)

| Files | Tests | Passed | Failed | Skipped |
|---|---|---|---|---|
| 79 (78 pass, 1 fail) | 814 | 808 | 6 | 0 |

The 6 failures are all in `tests/cro/shared/observation-repo.test.ts`:
the test calls `createCroDatabase(":memory:")`, which now requires a
Postgres `DATABASE_URL` (`DATABASE_URL is not set`). It is a stale
sqlite-era test and fails on the baseline too. Not caused by the move.

## Lead-audit baseline: NOT recorded

A.0 asks for 3 live reference audits (ecommerce, SaaS, lead-gen) with
webhook payloads, screenshot manifest and roadmap output. These need real
LLM provider keys and live crawling of third-party sites. The run was
unattended and secrets files are off limits to the agent, so no audits
were run. Gap to close by the owner (or A.6 on staging) before production
cutover: run the 3 audits on the old repo, save JSON here.
