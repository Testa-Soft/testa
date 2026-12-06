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

## Dependency pins (fix pass after review)

Merging the three standalone lockfiles into the root one re-resolved
everything (e.g. playwright 1.59.1 to 1.65.2, which changes the Chromium
build). To keep the move behaviour-neutral:

- Every direct dependency and devDependency of `apps/agent`,
  `apps/agent/frontend/cro` and `apps/agent/frontend/console` is pinned to
  the exact version resolved in the `pre-monorepo` lockfiles (no `^`/`~`).
- The root `pnpm-lock.yaml` was rebuilt from the pre-move root lockfile plus
  the three old lockfiles' importers and package/snapshot entries, so the
  transitive trees come from the old lockfiles too. Where a snapshot key is
  also used by a non-agent package, the root version was kept.
- Checked by walking the lockfile dependency graphs:
  - non-agent importers: resolved closure identical to the pre-move root
    lockfile (0 differences in all 13 importers);
  - `apps/agent`: identical to the old agent lockfile (488 vs 488) except one
    extra optional `@emnapi/runtime@1.11.3` (sharp wasm32 fallback);
  - `apps/agent/frontend/console`: identical (159 vs 159);
  - `apps/agent/frontend/cro`: 4 transitive patch-level differences, because
    the two frontend lockfiles disagree on shared snapshot keys and one root
    lockfile can hold only one: `@babel/parser` 7.29.2 -> 7.29.3,
    `@babel/compat-data` 7.29.0 -> 7.29.3, `electron-to-chromium`
    1.5.345 -> 1.5.349, `baseline-browser-mapping` 2.10.24 -> 2.10.27.
    (Build-time tooling only.)

Follow-up (separate task): upgrade the agent and frontend dependencies
(playwright, hono, zod, @google/genai, MCP sdk, vitest/vite, react, ...)
deliberately, with their own verification, and loosen the exact pins then.
