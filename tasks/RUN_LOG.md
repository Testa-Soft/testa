# Run log

Routine / agent session log. Most recent at top. Each entry: what was picked up, what shipped (draft PRs + branches), what's blocked, what's next on the queue.

---

## 2026-12-06 (Sun, overnight) — PRD 008: testa-agent move + collector site model / data quality

### Context

Owner asked to start everything without waiting; free hand on staging, production untouched.
Orchestrated from one session using dev-harness agents (implementer → reviewer), each track in its own worktree.

### Calls made without the owner (revisit in review)

- **Decision 11 accepted** (rollups beyond PRD 002), see PRD 008 §10.
- **testa-agent WIP** (orchestrator, crawl loop, URL/mode policy, schemas, a test, 2 scripts, docs/redesign) goes to branch `wip/pre-monorepo` in `bagdaddy/testa-ai`, not imported. `main` is tagged `pre-monorepo` and imported.
- **90-day page-view TTL** is written but kept out of `db/migrations/` (in `db/pending/`) so no production deploy can apply it before the DPA update. Applied to staging only.
- Contracts written first: `docs/prds/008-contracts.md`.

### Staging facts

`testa-staging-clickhouse` db `testa`: 9.87M events, 1.06 GiB compressed, ~116 bytes/row; 4.45M page_views, all `in_experiment = 1`, 3 projects, only 152 distinct URLs (seeded), 2026-02-26 → 2026-11-30.

### Progress

(updated after each wave)

- **Wave 1 started (3 implementers, in parallel):**
  - testa-agent move A.0–A.5 (testa-platform worktree; testa-agent repo gets `wip/pre-monorepo` branch + `pre-monorepo` tag).
  - Collector site model (PS) + data quality (DQ): task files, gated 90-day TTL, normalizer, rollups, `/site/*`, `/data-quality/*`.
  - crobot Insights domain C.1–C.3 in worktree `~/projects/crobot-agent-insights` (branch `feat/agent-insights` from `staging`).
- Specs added: `docs/prds/008-contracts.md`, `docs/prds/008-taxonomy-and-scoring.md`, task files `tasks/phase-B/*` (agent workflows) and `tasks/phase-C/*` (crobot).
- **Next:** review + merge each track (full checks, one at a time) → deploy collector staging → A.6 staging agent (create app/DB; keys need the owner) → wave 2 (B.1 Mastra trial, B.2 crawler entry point) → B.3–B.9.
- **Wave 1 + 2 reviews (all came back "changes needed", fixes in progress or done):**
  - **Move (`prd008/move`)**: reviewed, fixed (vitest exclusion, pinned deps + hand-merged lockfile, `--ignorefile` so `fly deploy` can't upload secrets, Biome overrides doc). Lead audit tree = `pre-monorepo` tag. Waiting to merge into `main` until the collector fixes finish (only one agent may run collector tests at a time).
  - **crobot `feat/agent-insights`**: 6 review fixes done; crobot `staging` pushed to `104fd25`. Contract §5 updated (`b43413c`). Forge deploy not checked yet.
  - **Collector site + DQ**: review blockers being fixed — migration 027 (MV on hot `events`) moves to `db/pending/` until soaked on staging; rollup answers return `null`/422 instead of 0 when not computed; `goal_broken_in_arm` needs an expected-count floor + significance test; `variation_not_rendering` skips split-URL arms; `no_exposures` uses the real start time. Plus perf (quadratic template grouping) and lock-ownership fixes.
  - **B.1 Mastra trial**: verdict "merge with fixes". Stream recorder logged aborted/errored streams as `ok`; replay flattens multi-turn/tool prompts; hung streams hold the shared Anthropic gate; verdict doc overclaimed (Bedrock Converse / Vertex SA = wiring only → PARTIAL until a live recorded run). Fixed in `e58026a`; the re-review **PASSED** after about 90 new probes. Small heuristic follow-ups (number words, link obfuscations) are being added. Waiting to merge after B.4; the live staging run waits for the collector DQ deploy.
  - **B.2 crawler**: fixes done (empty cookie jar, every redirect hop + main-frame nav vetted, stricter URL eligibility, `testaagent/` in experiment-core `NAMED_CRAWLER_RE`); re-review running.
- **A.6 staging infra created** (staging only): Fly app `testa-agent-staging`, volume `testa_agent_staging_storage` (fra, 3 GB), Postgres cluster `testa-agent-staging-db` (postgres-flex 16, 1 node) attached as `DATABASE_URL`, db `testa_agent`. Not deployed yet (needs the move merged + LLM keys).
- **Found:** the stock `flyio/postgres-flex:16` image has **no pgvector** (no extension files). B.3 needs it for "have we tested this" search → either a custom image with pgvector, Fly Managed Postgres, or ship B.3 with embeddings optional and add vector search later. Production `testa-agent-db` likely the same; check before A.7.

- **Merged to `main`:** `63d9743` (phase A move) and `339381d` (B.1 Mastra trial, conditional pass after 2 review rounds). Gate green: typecheck, all tests (collector clean on second run of a fresh DB), lint (only errors were in the untracked `scripts/seed/bioma/`).
- **Wave 3 started:** B.4 runs API + webhook client (`prd008/b4-runs`), B.3 storage part 1 (`prd008/b3-storage`: tables, R2/local driver, retention; vectors optional; lead-audit wiring after B.2 merges).
- **Collector:** second review cleared 12/13 fixes; remaining blocker = coverage guard reads the empty `page_daily` while 027 is pending (silent empty answers, and crobot staging already calls `/pages` for 30 days). Fix in progress.
- **B.2 crawler:** second review found new blockers in pages mode (process crash on context close, hashed assets blocked, wrong base after redirect, proving tests skip in CI, serialised fetches). Round 3 in progress. Lead audit unaffected.
- **Incident ~03:00: host disk full** (327 MB free). Cause: Docker VM disk (`Docker.raw`, 142 GB real) + caches. Freed ~21 GB by removing merged scratch worktrees and clearing the npm (12 GB) and Yarn (11 GB) download caches. Docker's VM disk is now throwing I/O errors (local ClickHouse read-only, `tp-redis` MISCONF, `docker builder prune` fails). Not restarted: that would stop the owner's other containers. Live collector / PG tests wait for the restart.

- **Branch state ~01:30 UTC (nothing below is on `main` yet):**
  - **Collector** (`worktree-agent-ae13bc1c5bd6ea972`): all review items fixed incl. the `page_daily` availability guard (422 `rollup_not_available`, mixed ranges clamped with `effective_from`). **Live ClickHouse tests not run (Docker down)** → merge after Docker restart + live suite twice.
  - **B.4 runs** (`prd008/b4-runs`): reviewed, all 10 fixes done (fail-closed callback allowlist + DNS check, PG not a boot dependency, fenced outbox, 64 KB/1 MB limits, 24 h retry horizon, run timeout, trial routes deleted). Off by default. **3 PG suites never executed** → run before merge.
  - **B.3 storage part 1** (`prd008/b3-storage`): built, not reviewed yet; PG/pgvector/S3 tests gated, not run.
  - **B.2 crawler**: round 5 in progress (third review found a third-party redirect-bounce cookie leak from the parallelisation fix, and order-confirmation URLs made eligible again).
  - **crobot staging** `2602fb4` deployed: adopts the agent's 409 `run_id`, 503 for in-progress redeliveries, late `run.*` attaches to timed-out dispatches.

- **B.2 crawler merged** (`c3c45ec`) after 7 fix rounds / 6 reviews. Pages mode = full Chromium with a profile that refuses all cookies, every request hop vetted, unrouted channels (speculation rules, WebSocket, SharedWorker, unload beacons, `fetchLater`, popups) closed, 20-visitor floor enforced inside `crawl()`, channel-inventory contract test. Discover mode (lead audit) unchanged except: `crawl()` now throws if no `claude` client is passed (the only caller always passes one). New `testa check-browser` post-deploy self-test. Local gate green except 1 collector test needing Redis writes (Docker down); CI runs it.
  - **Prod config change waiting for the next prod deploy:** `apps/agent/fly.toml` `BROWSER_LAUNCH_CONCURRENCY = '1'` (full Chromium ≈ 2× memory on the 1 GB VM). This also limits production lead audits to one browser at a time. Revert the line before deploying if that's not wanted.

- **B.5 W3 data quality** (`prd008/b5-w3`, on top of b4-runs): built, 44 tests, agent suite green, LLM explanations guarded against invented numbers (retry once → templates). Review: changes needed. The number guard accepts numbers that are wrong by 100x (it scales every value by ×100/÷100). Digits from untrusted strings get onto the allowed list. Bare domains pass the URL check. The templates read threshold 0 as an expected minimum. Fixtures were built from assumed collector shapes. Fixes in progress.
- **B.7 W4 readout** (`prd008/b7-w4` = b5-w3 + b3-storage, head f6d5114) is built and under review.
  - The verdict is decided in code, with fixtures recorded from the collector's real `runStats`.
  - Text is checked by a unit-aware guard.
  - v1 (`fidelity: lite`) runs return partial.
  - Boot now also runs the storage migrations.
  - **Contract gap:** the run request has no primary or guardrail metric. W4 adds optional `input.primary_metric` / `guardrail_metrics` / `mde`; without them a run returns partial `missing_metric_spec`. crobot must send these before staging readouts work.
  - **Review: changes needed, fixes in progress:**
    - A DQ fail on any metric made every readout `invalid`.
    - The stop event raced the collector's final modeler run.
    - The number guard accepted P as lift and ignored sign words.
    - Multi-arm ranking hid valid winners.
    - Metric-formula tests could not fail.
    - Decided: the readout gets `primary.direction` + `primary.variation_id` (contracts updated on the branch).
  - **Follow-ups found:**
    - crobot must send `primary_metric`/`guardrail_metrics`/`mde` when dispatching W4 (`AgentTriggers.php` sends `input: []`).
    - Collector DQ picks the alphabetically first subscription key as "primary" (`data-quality/build.ts:84`), so goal checks look at the wrong metric.
    - Fixed on the collector branch in `11e4b90` (unit tests only; the live CH suite was edited blind and must run before merge). Goal checks now run per experiment goal metric and every check carries `metric_key`. CORE events a site never fires no longer fail DQ.
    - **Gap:** crobot preset goals (purchase, lead_register, funnel steps) aren't in the config, so they aren't goal-checked. Closing that needs crobot to send goal keys or a primary in the subscription.
- **B.5 W3:** follow-up guard gaps closed (`93ebfe6`); full agent suite green (1435 passed). Adapted to the `metric_key` shape (`47a081a`); full agent suite green (1457 passed).
- **B.7 W4:** all review fixes are in (HEAD `d4f280c`, merges b5-w3 `47a081a`):
  - DQ is scoped to W4's primary.
  - Stop-race polling uses `stopped_at`/`next_run_at`.
  - The number guard is field-bound.
  - Multi-arm ranking uses `chance_to_be_best`.
  - Formula tests are hand-computed from crobot's `MetricDeriver`.
  - Full agent suite: 1706 passed.
  - Re-review running.
- **crobot:** adding the W4 dispatch inputs (`primary_metric`, `guardrail_metrics`, `mde`, `stopped_at`) and readout `direction` display on `feat/agent-insights` (not pushed until reviewed).
  - Done as crobot `e46fb2e`. W4 inputs come from goal ranks (primary/guardrail) through `GoalMetricMapper`; `mde` from analytics settings (default 0.15); `stopped_at` is the trigger time, because crobot stores no stop timestamp. The readout view shows direction-aware lift.
  - **Pest tests NOT run:** `crb-php` won't start (read-only Docker disk), and host PHP lacks the test DB credentials. crobot has no CI, so it is held off `staging` until the tests run.
  - Limits: crobot goals carry no direction or revenue kind, so everything is sent as rate/higher. Funnel-step and count goals can't be expressed.
  - crobot `c92c774`: an invalid readout may carry null lift/ci/P (null still rejected for other verdicts); the view shows "Not measured". The `validated()` rule check passed in a standalone script; the Pest tests are still unrun.
- **B.7 re-review:** changes needed. A final run from an earlier stop was accepted; placeholder zeros were stored as real numbers. Contract changed so primary numbers can be null only for `invalid`. Guard semantics, blocked-winner guardrail reporting and boot migration timeouts are in the same fix round.
- **B.7 W4 PASSED** (4th review, HEAD `ee56ecf`, includes b5-w3 `cf16153`).
  - Boot proofs restored.
  - Templates print exact counts and are guarded at runtime: a grid test of every verdict × direction × kind × P × lift gives zero rejections.
  - Full agent suite: 1780 passed.
  - Known guard limits are listed in `tasks/phase-B/B.7-contract.md`.
- **B.5 W3** HEAD `cf16153` (exact counts in templates); full agent suite: 1483 passed.
- **B.3 storage:** first review CHANGES NEEDED. Fixed in `b1acff9..3c313ab`:
  - Tests now warn loudly when skipped; `test:storage-live` fails on a skip.
  - Retention takes a `FOR UPDATE` per snapshot and only deletes keys under `leads/{auditId}/`.
  - `screenshot_keys` has a fixed shape.
  - Constraint fingerprints mean an unchanged boot runs no DDL.
  - Upserts check the tenant.
  - Only image content types are stored.
  - URLs are scrubbed (vendored `pii.ts` + parity test).
  - Re-review: no code blockers. **Still needs `pnpm --filter @testa-platform/agent test:storage-live` against postgres:16 + pgvector + MinIO (0 failed, 0 skipped).**
  - b7-w4 and b6-w2 must re-merge b3 (take b3's `schema.ts` and `units.test.ts`).
- b7-w4 re-merged b3 `3c313ab` (`1cae451`); full agent suite 1876 passed.
- **crobot `feat/agent-insights`** (unpushed, Pest tests unrun because `crb-php` is down):
  - W4 inputs, null numbers on invalid, the agent read route `GET /api/agent/experiments/{id}` (agent key, at least 32 chars, explicit field list, `agent_enabled` only).
  - Review fixes:
    - Archiving a started v2 experiment now PUTs `stopped` first, then a DELETE runs 2h later. The delete is guarded by an archive generation counter, so only the newest archive's delete runs.
    - The PII test now uses real history and asserts exact key sets.
    - Dispatch notes are visible to staff.
  - Two new migrations.
  - Open: one key is used both for crobot calling the agent and for agent reads. A separate inbound read key would be safer (owner decision).
- **B.6 W2 capture** (`prd008/b6-w2`, head `e633dc0`): built with the crobot agent read route, anti-flicker removal + blank detection, DNS vetting, orphan blob cleanup. Not run against live crobot. Independent review running.
- **Merge order once Docker is back:** collector (live CH suite ×2, incl. `11e4b90`) → b4-runs (PG suites) → b3-storage (review + PG/pgvector/S3) → b5-w3 → b7-w4. Then crobot `feat/agent-insights` `e46fb2e`+`c92c774` (Pest suites unrun) → crobot `staging`.
- **Docker is still broken** (checked again): `tp-redis` MISCONF (can't write), `testa_db` not running, and `exec` inside containers fails with I/O errors. The collector, B.4 and B.3 merges are still waiting on a Docker restart.

### Owner follow-ups (morning)

- **Retro candidate (`/dev-harness:retro`)**: also W3 built fixtures and templates from assumed collector shapes, and its guard tests only checked rejection, never false accepts. twice tonight an implementer weakened a safety guard while fixing perf/false positives and proved it only with a speed test (B.2 third-party `route.continue()`; eligibility widening). Also recurring: tests that skip silently when Docker/Chromium are missing.
- To run the agent PG suites without Docker, a native Postgres (`brew install postgresql@16`) would do; not installed without your OK.

- **Restart Docker Desktop** (its disk hit I/O errors when the host filled up). Then consider `docker builder prune` (38 GB of reclaimable build cache) and re-run the live collector suite + agent PG tests that were skipped.
- Drop local ClickHouse scratch DBs: `rv_review_ps`, `rv_review_main`, `prd008_fix`, `prd008_full`, `prd008_full2`, `main_gate_63d9743` (the guard hook blocks agents from `DROP DATABASE`). Scratch dirs under the session scratchpad (`br`, `store`, `rv`, `rvmain`, `base`, `fz`) can go too (guard blocks `rm -rf`).

- LLM keys for `testa-agent-staging` (`ANTHROPIC_API_KEY` and/or Bedrock/Vertex), `CRO_AGENT_API_KEY` + `AGENT_WEBHOOK_SECRET` shared with crobot staging Forge env; then A.6 lead-audit e2e and the lead-audit baseline (couldn't run without keys).
- pgvector choice for the agent DB (see above).
- Pre-existing: public CRO frontend has a hardcoded `CRO_API_KEY` fallback `'cro-secret-123'`; consider `BROWSER_LAUNCH_CONCURRENCY=1` on prod `testa-agent` (1 GB VM).
- Staging ClickHouse has no `metric_daily` table.

---

## 2026-10-16 (Fri) — PRD-006 P6 part B: validation run + report

### Context

Orchestrated session (assignment 7, branch `feat/prd006-p6b` from feat/prd006 @ `553f7c6`).

### Done

| What | Commit |
|---|---|
| V13: products/distributions shares round half-to-even like the oracle (37/128 → 0.289062) | `fd4969b` |
| V9 Playwright spec — 19/19, no changes | — |
| Full `pnpm prd006:validate --port 8093` (CH `prd006_p6`, Redis DB 12): 55/57 checks; flows V1–V9, V11, V13–V17 pass; V12 fail; V10 skipped | report |
| `docs/prds/006-validation-report.md` + environment, reproduce, V10, open items; V12 added to the PRD human queue | this commit |

### Blocked / open

- **V12** RPV identity ±1e-6 cannot hold on cent-rounded rows (Δ 1.5e-6–3.9e-6). Spec unchanged; human to decide (suggested ±0.01 × rows / visitors).
- **V10 unverified.** Run 1 (load 9.3): ingest got `503 redis unavailable` after ~123 s, the Docker daemon went down; runs 2–3 could not start. Stats 20×3 p95 ≈ 299 ms (limit 300). Docker not restarted by this session (shared). Rerun ×3 on a quiet machine.
- Orchestrator session `testa-platform-9d` became unreachable during V10 (socket gone).

### Next

V10 rerun once Docker is back; human decisions on the PRD-006 open questions.

---

## 2026-05-07 (Thu) — Phase 3 continuation (lifecycle wired end-to-end)

### Context

User said "continue" with no other input. Worked through the modules that turn the standalone pieces (loader, cookies, consent, audience, traffic) into a coherent runtime that mutates the customer's DOM and exposes the legacy compat surface.

### Merged into main this session (4 implementation + 1 status)

| PR | What | Tip on main |
|---|---|---|
| `feat/3.2-runtime-entry` | Composition root: drains queue, wires live API, runs first cycle, fires `_testa.load()`. Strict-consent gating. Error-isolated phases routing failures to `_pixel_health`. | `c64f9cd` |
| `feat/3.5-spa-nav` | 50 ms debounce + canonical URL diff (drops `_testa_*` / `_tu`, sorts query keys, lowercases host). Listens to `popstate` + `hashchange`. Per-project `spa.hash_routes` flag. Throw-isolated. | `87270b2` |
| `feat/3.9-variation-apply` | CSS / HTML / text / attribute / JS appliers. MutationObserver for late-arriving selectors. Idempotent CSS via global `<style>` tags. JS via `new Function(code)()` (intentional). Pipeline: `audience → assign → applyVariation → DOM`. | `1838ff7` |
| `feat/3.12-legacy-globals` | Full `window.Analytica.*` surface (every constant + mutable field per the inventory) + 3.6-parity event emitter (history replay, dedup, error isolation). Fires `variation_assigned` + `variation_applied`. | `b8fa5bc` |
| `chore/phase3-batch-3-status` | Marks 3.2 / 3.5 / 3.9 / 3.12 done; updates README. | _this commit_ |

### Phase 3 status

| Task | Status |
|---|---|
| 3.1 Loader + queue + monkey-patch | ✅ done |
| 3.2 Runtime lifecycle | ✅ done (this session) |
| 3.3 Cookies | ✅ done |
| 3.4 Consent | ✅ done |
| 3.5 SPA navigation | ✅ done (this session) |
| 3.6 IDB outbox + transport + `_pixel_health` | pending — events still queue in-memory only |
| 3.7 Audience rule engine | 🟡 in_progress (visitor.custom AST deferred) |
| 3.8 Traffic + freq + mutex | ✅ done |
| 3.9 Variation apply | ✅ done (this session) |
| 3.10 Redirect engine | pending — competitive bar feature |
| 3.11 SPA redirect harness | pending |
| 3.12 `window.Analytica.*` legacy | ✅ done (this session) |
| 3.13 Legacy `/api/leads` HTTP calls | pending |
| 3.14 Bundle build | partial |
| 3.15 Test coverage | accumulating |

### What works end-to-end now

A customer site that loads the pixel will:

1. Get `window._testa` queue stub immediately (loader, sync).
2. History `pushState`/`replaceState` patched + dispatching `_testa:locationchange`.
3. Once runtime hydrates: drains queue, replaces stubs with live impls.
4. Reads `window.cfPrefill.project` for the project config.
5. For each active experiment:
   - Builds EvalContext (page, visitor cookies, geo from `cfGeoData`, device from UA, time).
   - Evaluates the audience tree if present.
   - Bucketing via xxhash32 + freq cap + mutex group guards.
   - Applies the chosen variation's `changes[]` (CSS/HTML/text/attr/JS) — with MutationObserver for late-rendered DOM.
   - Fires `experiment_view` (queued), legacy `variation_assigned` + `variation_applied` events.
6. Resolves `_testa.load()`.
7. SPA route changes re-run the cycle (debounced, canonical-URL-diffed).
8. `window.Analytica.*` is fully populated; customer code listening on `eventEmitter.on('variation_applied', ...)` fires correctly.

The one missing link is **the network**: events queue in `_pendingEvents` (in-memory) rather than going to `/track`. Phase 3.6 (IDB outbox + transport) replaces this sink. Without it, no data reaches the collector — but the rest of the pixel works correctly in a browser.

### Pixel test stats

Started this session at 128 tests. Now at **218 passing** across:
loader, monkey-patch, cookies, storage, consent, audience, xxhash, traffic, lifecycle, spa, url-canonical, variation apply, legacy globals, eventEmitter.

Edge worker still at 82.

### How to actually see this in a browser

```sh
pnpm --filter @testa-platform/pixel build
```

The two artifacts in `apps/pixel/dist/` (`loader.min.js` + `runtime.min.js`) can be served from any local web server. To smoke-test:

```html
<!doctype html>
<html>
<head>
  <script>
    window.cfPrefill = {
      project: {
        project_id: 1, slug: 'demo', integration_version: '4.0', consent_mode: 'aware',
        published_at: '2026-05-07T00:00:00Z', config_hash: 'abc',
        experiments: [{
          experiment_id: 17, status: 'active', traffic_allocation: 100,
          rules: [], goals: [],
          variations: [
            { variation_id: 100, weight: 50, changes: [{ type: 'css', selector: '.cta', styles: { background: '#ff6600', color: '#fff' } }] },
            { variation_id: 200, weight: 50, changes: [{ type: 'css', selector: '.cta', styles: { background: '#0066ff', color: '#fff' } }] }
          ]
        }]
      },
      env: 'development'
    };
  </script>
  <script src="/loader.min.js"></script>
  <script src="/runtime.min.js" defer></script>
</head>
<body>
  <button class="cta">Buy</button>
  <script>
    window._testa.load().then(() => console.log('pixel ready', window.Analytica));
  </script>
</body>
</html>
```

Visit it; the button should be orange or blue depending on bucketing. `window.Analytica` should have all the expected fields. `_testa.q` should be empty after hydrate.

### Remaining priorities

1. **3.6 IDB outbox + transport** — only thing keeping events from leaving the browser. Once it lands, the pixel → edge → collector path is complete.
2. **3.10 redirect engine** — the user-flagged competitive bar feature. Big task; uses everything that's now in place.
3. **3.13 legacy `/api/leads`** — needed for crobot legacy dashboards to keep working.
4. **3.15 test coverage** — already at ~80% via per-task tests; adding integration tests would close the loop.

### Things the runtime does not yet do

- Send events anywhere (3.6).
- Redirect (3.10).
- Call `/api/leads` (3.13).
- Build with hash-named runtime URL (3.14).
- Have a Playwright e2e suite (3.15).

---

## 2026-05-07 (Thu) — Phase 3 implementation sweep (pixel)

### Context

User asked "wanna start phase 3?" with no other input needed. Answered yes and worked through the foundational pixel modules.

### Merged into main this session (5 implementation + 1 status)

| PR | What | Tip on main |
|---|---|---|
| `feat/3.1-loader` | Sync loader: queue stub + history monkey-patch (microtask ordering, idempotent, bfcache re-install). Drive-by fix to esbuild config. Loader bundle: 1037 bytes. | `fccc6fd` |
| `feat/3.3-pixel-cookies` | All 7 _testa_* cookie helpers + storage primitives with localStorage mirror (survives ITP). | `2f67b45` |
| `feat/3.4-consent` | State machine, CMP listener, strict-mode hold/release, subscriber error isolation. | `d97c6a6` |
| `feat/3.7-audience` | AudienceCondition + AudienceLeaf in shared-types. Evaluator covers all leaf types except `visitor.custom` (deferred — needs crobot AST compiler). | `89b2ed2` |
| `feat/3.8-traffic` | xxhash32 (verified against reference vectors), assign() with cookie-first lookup + freq cap + mutex group + traffic allocation, recordExposure(). | `dbbfd7a` |
| `chore/phase3-batch-1-status` | Marks 3.1, 3.3, 3.4, 3.8 done; 3.7 in_progress (visitor.custom deferred). | `48cb121` |

### Phase 3 status

| Task | Status |
|---|---|
| 3.1 Loader + queue + monkey-patch | ✅ done |
| 3.2 Runtime entry / lifecycle | pending — natural next step (wires what's already built) |
| 3.3 Cookies | ✅ done |
| 3.4 Consent | ✅ done |
| 3.5 SPA navigation (consumer side) | pending |
| 3.6 IDB outbox + transport + _pixel_health | pending |
| 3.7 Audience rule engine | 🟡 in_progress (evaluator done; visitor.custom AST deferred to 3.7b) |
| 3.8 Traffic + freq + mutex | ✅ done |
| 3.9 Variation apply | pending |
| 3.10 Redirect engine | pending |
| 3.11 SPA redirect harness | pending |
| 3.12 window.Analytica.* legacy | pending |
| 3.13 Legacy HTTP calls | pending |
| 3.14 Bundle build | partial (esbuild config fixed; needs size-cap CI) |
| 3.15 Test coverage | running coverage already at ~80% via per-task tests |

### Pixel test stats

- Start of Phase 3: 2 tests passing (smoke only).
- End of this session: **128 tests passing** across loader, cookies, consent, audience, traffic, xxhash.
- Bundle: loader 1037b, runtime stub 458b (both well under their caps).

### Things that fought back

A few sharp edges worth noting for next time:

- **JSDoc + literal `*/`**: writing `viewport/utm_*/tracker_version` inside a JSDoc comment terminates the comment. Burned us once in 2.3 already; bit me again in another file. Lesson: stop putting the literal `*/` substring inside any block-comment context.
- **happy-dom `Number('')` → 0**: an empty cookie value (which we get after `Max-Age=0` erase in happy-dom) silently coerces to 0. Fixed by treating empty cookie value as absent in `readCookie`.
- **biome `noNonNullAssertion`** keeps catching `arr[i]!` patterns. Workaround: keep an explicit `?? 0` next to every indexed access in tests, or assign to a local first.
- **Workers `Request.cf` is read-only.** Forces purer test contracts (take inputs explicitly, build them from `request.cf` only at the route level).

### What's NOT done that's worth flagging

- **`visitor.custom` audience leaf returns false** until crobot ships its JS-to-AST compiler (Phase 5.x). Customers using custom JS audiences are silently excluded; safer than evaluating arbitrary JS via eval(). Documented in code with TODO.
- **3.7 legacy targeting[] compat** not written yet — not strictly needed until we onboard a 4.0 project that imports from a 3.x admin form.
- **3.2 runtime lifecycle** is the natural next step; assembles the parts that 3.1, 3.3, 3.4, 3.7, 3.8 individually built.
- **Edge `/track` POST handler still returns 501** — same status as before this session. Wiring is its own task (effectively part of 2.8 integration).

### How to run / test what's there

```sh
pnpm install
pnpm -r typecheck                                 # all green
pnpm lint                                         # all green
pnpm --filter @testa-platform/edge test           # 82 passed
pnpm --filter @testa-platform/pixel test          # 128 passed
pnpm --filter @testa-platform/pixel build         # produces dist/loader.min.js + dist/runtime.min.js
```

For ClickHouse smoke:
```sh
docker compose up -d clickhouse
for f in apps/collector/db/migrations/*.sql; do
  docker compose exec -T clickhouse clickhouse-client --multiquery < "$f"
done
```

For collector tests: needs `bun` installed. Skipped in this session.

---

## 2026-05-07 (Thu) — Phase 2 implementation sweep

### Context

User said "merge all to main, no separate PRs needed, continue working." Authorized direct fast-forward merges and broad autonomous progress.

### Merged into main this session (10 PRs)

In order:

| PR | What | Tip on main |
|---|---|---|
| `feat/events-schema-extensions` | Q6 schema decision applied (rename ts→client_ts, ingested_at→server_ts; add viewport/utm/region_subdivision/city) | `3eead1b` |
| `docs/capture-remaining-grilling` | SETNX dedup + per-customer workers + freq cap + xxhash32 captured in arch docs | `cda8973` |
| `docs/task-file-corrections` | Phase 1.4 + 3.8 corrected for grilling decisions | `67267e4` |
| `chore/run-log-update-3` | Previous RUN_LOG | `aa5d0ad` |
| `docs/architecture-system-diagram` | 5 PNG-rendered Mermaid diagrams (after SVG-blocked feedback) | `662a1bd` |
| `feat/2.2-edge-cookies` | first-party cookie module (parseCookies, getOrCreateVisitorId, domainForHost, evictUuidCookie) | `b3a4aa5` |
| `feat/2.3-edge-enrich` | geo + UA enrichment (UAParser + truncateIp + region_subdivision/city from cf) | `a377fcb` |
| `feat/2.7-kv-serve` | GET /projects/:slug.js — KV-backed pixel assembly + cfPrefill + ETag + XSS-safe JSON | `8e73c28` |
| `feat/2.4-bot-filter` | bot signal heuristics (verifiedBot drop + headless / empty UA / no-accept-language / bad-ASN tagging) | `6cba0a7` |
| `feat/2.6-ingest-forward` | HMAC-SHA256 sign + POST /_ingest with retry/poison semantics; wired BatchBuffer's flushFn | `f55434d` |

Plus 2 small `chore` commits marking task files done.

### Phase 2 status

| Task | Status |
|---|---|
| 2.1 Hono router | ✅ done |
| 2.2 Cookies | ✅ done (this session) |
| 2.3 Enrichment | ✅ done (this session) |
| 2.4 Bot filter | ✅ done (this session) |
| 2.5 BatchBuffer DO | ✅ done |
| 2.6 HMAC + POST | ✅ done (this session) |
| 2.7 KV serve | ✅ done (this session) |
| 2.8 Tests (miniflare + integration) | pending — all blockers now done |
| 2.9 wrangler deploy to staging | PAUSE for human |

**Phase 2 implementation modules are 100% complete.** What remains: integration testing (2.8) and a /track POST handler that wires cookies → enrich → bot-filter → BatchBuffer.add. The wiring isn't a scoped task on its own — natural fit for Phase 2.8 since miniflare can verify the full chain end-to-end.

### Test stats

- Edge worker: **82 tests passing** (was 14 at start of this session). Coverage spans cookies, enrichment, bot filter, KV serve, HMAC ingest, BatchBuffer DO.
- Pixel + shared-types: pass.
- Collector: bun-dependent (still not installed locally).

### What's next on the queue

1. **2.8 Edge integration tests** (miniflare + /track end-to-end). Naturally pulls in the /track POST wiring.
2. **1.4 Collector /_ingest route** — implementation; HMAC verify + Zod + SETNX-before-XADD per the captured task spec. Bun-dependent.
3. **1.5 Consumer worker** — XREADGROUP → CH INSERT loop. Bun-dependent.
4. **1.2 Migration runner** — bun script to apply the SQL migrations and track in `_migrations`. Bun-dependent.
5. **1.6 FX rates sync** — needs cron-host grilling (CF Cron Trigger? Bun setInterval? Sidecar?).
6. **Phase 3 implementation** — pixel runtime; 15 task files already authored.
7. **Phase 4/5/6 task corpus authoring** — meta-task; user input needed on stats methodology + crobot specifics.

### Patterns learned this session

A few Workers / TS edge cases worth remembering for future tasks:

- `Request.cf` is **read-only** in the Workers runtime. `Object.assign(req, { cf })` throws. Take cf as a separate function arg in pure functions; build it from `request.cf` only in the route handler.
- Embedding JSON inside a `<script>` tag: must escape `</script` and `<!--` to defend against XSS via poisoned KV values. `safeJson()` helper in `apps/edge/src/serve/render.ts`.
- `*/` inside JSDoc block comments terminates the comment early. Don't write `viewport/utm_*/tracker_version` in JSDoc — TS parser will eat half your file.
- biome's `noNonNullAssertion` rule fires on `[...set][0]!` test idioms; use an explicit guard with `throw` instead.

### Stopping point

Stopping here so the user can review the Phase 2 work in main before more changes pile on. Phase 2 implementation modules are complete; integration / wiring is the next natural step but it'll change shared route code and benefits from a review pass first.

---

## 2026-05-06 (Wed) — late, after second grilling session + autonomous continuation

### What happened

User returned and asked to be grilled on the remaining open architectural questions. Six grilling questions resolved in sequence (Q6–Q11), all captured to project memory. Then user authorized merging the in-flight batch and asked agent to continue autonomously.

### Six grilling decisions reached this session (saved to memory)

| Q | Topic | Decision |
|---|---|---|
| Q6 | Events-table schema gaps | Add viewport_w/h, tracker_version, utm_*, region_subdivision, city. Rename ts→client_ts, ingested_at→server_ts. No raw IP. |
| Q7 | Code style (8 sub-decisions) | Plain throw + try/catch; console.* in pixel/edge, pino in collector; functional DI with `__setForTests`; immutable in domain code; Zod at edge+collector only; functions over classes; vitest+bun:test; **400 LOC max per TS file** (stricter than global). |
| Q8 | Variation bucketing | Deterministic xxhash32 with frozen `seed=0xABCDEF`. User's rationale: Math.random() causes SRM drift that confuses mid-level specialists. |
| Q9 | Event dedup mechanism | SETNX-before-XADD with 10-min TTL, applied to a configurable allow-list `INGEST_DEDUP_EVENT_NAMES`. Replaces the (incorrect) "deterministic stream IDs" sketch from earlier docs. |
| Q10 | Frequency cap + mutex groups | Both ship: per-experiment `frequency_cap: { max, window }` and `mutex_group: string`. Cookie-persisted. Hold-out groups deferred. |
| Q11 | Multi-tenancy / rate limits | **No technical rate limiting.** Per-customer worker deployment provides isolation (CF auto-scales independently); crobot's monthly lead quota is the only cap. Collector keeps a circuit breaker for catastrophic protection of shared infra. |

Memory pointers in `~/.claude/projects/.../memory/MEMORY.md`. Each decision has its own `architecture_*.md` file.

### Merged into main this session (7 PRs, fast-forward)

Earlier session's 6 PRs landed first, then `chore/post-merge-status-batch-2`:

| PR | Tip on main |
|---|---|
| `chore/post-merge-task-status` (1.1+1.3 done markers) | `c1018b7` |
| `docs/legacy-globals-inventory` (full window.Analytica.* surface) | `7c907eb` |
| `docs/phase-3-task-corpus` (15 Phase 3 task files) | `5ce0422` |
| `feat/2.1-hono-router` (route split) | `5ce762d` |
| `feat/2.5-batch-buffer-do` (DurableObject batch buffer) | `1da206b` |
| `chore/run-log-update-2` | `74a5f71` |
| `chore/post-merge-status-batch-2` (2.1+2.5 done markers) | `c1246d0` |

Total in main: 13 commits. main is at `c1246d0`.

### Pushed for review (3 PRs, awaiting morning testing)

These are NOT merged. User said "I will test everything tomorrow" before continuing — new work goes through PR review.

| Branch | What | PR URL |
|---|---|---|
| `feat/events-schema-extensions` | Implements Q6 schema decision: rename ts→client_ts, ingested_at→server_ts; add viewport/tracker_version/utm_*/region_subdivision/city to `events` + 5 MVs + shared-types `PixelEvent`/`EnrichedEvent`. Smoke-tested live against CH 24.10. | https://github.com/bagdaddy/testa/pull/new/feat/events-schema-extensions |
| `docs/capture-remaining-grilling` | Updates 02-collector.md + 03-data-model.md (SETNX-before-XADD, replaces wrong "deterministic stream IDs"); 05-rollout.md + 01-tracker.md (per-customer workers, no rate limiting); legacy-globals-inventory.md (adds `_testa_freq_*`, `_testa_mutex_*`, freq/mutex globals); project-config-shape.md (adds `frequency_cap`, `mutex_group`, xxhash32 bucketing rationale). | https://github.com/bagdaddy/testa/pull/new/docs/capture-remaining-grilling |
| `docs/task-file-corrections` | Updates Phase 1.4 task file (Zod schema with new fields, SETNX-before-XADD pattern, ingest tests for dedup) and Phase 3.8 task file (xxhash32 with SRM rationale, removes "must match 3.6 hash" constraint since 3.6 uses Math.random). | https://github.com/bagdaddy/testa/pull/new/docs/task-file-corrections |

### Verification per PR

- `pnpm -r typecheck`: ✓ on `feat/events-schema-extensions` and `docs/*`
- `pnpm lint`: ✓ on all
- `pnpm --filter @testa-platform/edge test`: ✓ 14 passed (event fixture updated to new field names)
- Live ClickHouse 24.10: 9 migrations apply on fresh DB; INSERT propagates to MV ✓
- `pnpm --filter @testa-platform/collector test`: ⚠️ NOT RUN (bun missing on dev box — same blocker as before)

### Remaining open queue (for next session)

- **Phase 4** (collector read API: `/api/v1/metrics/{aov,rpv,sessions,...}`) — corpus needs scoping. Welch's t-test + bootstrap CIs decisions not yet captured.
- **Phase 5** (crobot integration) — needs context I don't have at hand on testa-admin / Filament forms; user-driven.
- **Phase 6** (per-customer worker provisioning) — new phase per Q11 decision. Wrangler template, CF API deploy fan-out, decommission flow.
- **Phase 2.2 / 2.3 / 2.7** — implementation tasks (cookies, geo+UA enrichment, KV serve). Unblocked, code-ready.
- **Phase 1.6** (FX rates) — needs grilling on cron host (CF Cron Trigger? Bun setInterval? Sidecar?).
- **Phase 1.2** (migration runner) — bun-dependent.

### What I deliberately did NOT do

- Did not author Phase 4/5/6 task corpora — Phase 4's stats (Welch's t-test parameters, bootstrap iterations) and Phase 5's crobot-side details need user input. Better to ask than guess.
- Did not implement Phase 2.2/2.3/2.7 — would have stacked more code PRs the user hasn't reviewed yet. Better to wait for the morning test pass on what's already pushed.
- Did not delete merged remote branches (denied earlier; user can clean via GitHub UI).

### Final state for the morning

- main has 13 commits of solid foundation work.
- 3 draft PRs awaiting review on top of main.
- All architectural decisions reached in tonight's grilling are captured in BOTH project memory AND the repo (so future agent runs can read them without conversation context).
- `docs/reference/legacy-globals-inventory.md`, `docs/reference/audience-schema.md`, and the updated arch docs are the canonical sources of truth for the next implementer.

### Routine instruction for resumed sessions

When resuming: read `~/.claude/projects/.../memory/MEMORY.md` first (now ~10 entries), then `tasks/RUN_LOG.md`, then `tasks/README.md`. The lowest-numbered pending unblocked task is `2.2` (cookies module). Phase 3 corpus is fully scoped but blocked-by edges (3.x → 3.x dependencies); pickup order is per the README.

---

## 2026-05-06 (Wed) — overnight, continued after user said "merge everything yourself"

### Summary

The user authorized merging the 4 prepared draft PRs and asked what else could be done without input. Executed the merges via direct fast-forward push to `origin/main` (no `gh` CLI available); each branch was rebased onto the latest main first so the history is linear. Then continued through the autonomous-work queue: legacy-globals inventory doc, Phase 3 task corpus (15 tasks), task 2.1 (Hono router split), task 2.5 (DurableObject batch buffer).

### Merged into main (4 PRs, fast-forwarded in order)

| PR | Tip SHA on main |
|---|---|
| `feat/1.1-clickhouse-schema` (chore baseline + schema files) | `3974e58` |
| `docs/architecture-grilling-decisions` | `72c0ef2` |
| `feat/1.3-clickhouse-singleton` | `4e29835` |
| `chore/run-log` | `de88e1c` |

The duplicate chore-baseline patch on the 1.3 branch (cherry-picked from 1.1) was auto-skipped by `git rebase` once 1.1's chore commit was already on main.

The merged feature branches still exist on origin (branch deletion was denied — user authorized the merges, not branch cleanup). User can delete them via the GitHub UI.

### Pushed for user review (5 more draft branches)

| Branch | What it does | Stacked on |
|---|---|---|
| `chore/post-merge-task-status` | Marks 1.1 + 1.3 task files `status: done` with commit SHAs recorded; flips README index | main |
| `docs/legacy-globals-inventory` | Full enumeration of `window.Analytica.*` from 3.6/script.js (`docs/reference/legacy-globals-inventory.md`) — every constant, mutable field, method, plus customer-extension patterns and the 4.0 implementation contract | main |
| `docs/phase-3-task-corpus` | Authors Phase 3 task files (15 tasks: loader, runtime, cookies, consent, SPA, IDB outbox, audience, traffic, apply, redirect, redirect harness, legacy globals, legacy HTTP, bundle, tests). Reflects the 5 grilling decisions. Per AGENTS.md "Authoring future-phase tasks" rule. | main |
| `feat/2.1-hono-router` | Splits `apps/edge/src/index.ts` into `routes/{health,serve,track}.ts` + `types.ts`. New tests; 7 passing (was 2). | main |
| `feat/2.5-batch-buffer-do` | DurableObject batch buffer: in-memory FIFO, FLUSH_AT_COUNT=50 immediate flush, 500 ms alarm-based flush, exp backoff retry (500 ms→8 s) on flush errors, in-memory only (no DO storage per add). Stub flushFn — Phase 2.6 swaps in HMAC + POST. 7 dedicated tests. | feat/2.1-hono-router |

### Verification

All branches: `pnpm -r typecheck` ✓, `pnpm lint` ✓. Test counts as of feat/2.5 tip: edge has **14 passing** (was 2 on main); pixel + shared-types pass. Collector tests still need `bun` (not installed locally).

Live ClickHouse 24.10 smoke test passed during 1.1; the `allow_nullable_key = 1` MV bug was caught and fixed in the same PR (docs updated to match).

### Open questions queued for morning grilling (no change from last RUN_LOG entry)

The same 8 questions are pending, but #6 (window.Analytica.* inventory) is now done — captured in `docs/reference/legacy-globals-inventory.md`. Remaining priority order:

1. Events-table schema gaps (viewport, screen, client_ts vs server_ts, tracker_version, raw IP policy).
2. Deterministic Redis stream ID specifics — strictly monotonic constraint vs hash-based dedup. Implementation detail before 1.4.
3. Hash function for consistent variation bucketing — backwards-compat with 3.6 buckets matters for mid-experiment cutover. Reading the 3.6 source for the hash function is on 3.8's task file but worth confirming.
4. Frequency capping / mutual exclusion design.
5. Multi-tenancy / per-project rate limits + quotas (collector + edge).
6. ~~`window.Analytica.*` exact inventory~~ — DONE, see `docs/legacy-globals-inventory` PR.
7. Code-style preferences (error handling, logging stack, DI, immutability bias for browser APIs).
8. Phase 4/5 task corpus — Phase 3 is now scoped; Phase 4 (collector read API) and Phase 5 (crobot integration) still need scoping.

### Recommended morning order

1. Land `chore/post-merge-task-status` first (purely informational, low-risk, marks 1.1/1.3 done).
2. Land `docs/legacy-globals-inventory` (informational; underpins Phase 3).
3. Land `docs/phase-3-task-corpus` (the big one — 15 task files; review and adjust before approving).
4. Stack: land `feat/2.1-hono-router` first (route split, no behavior change), then `feat/2.5-batch-buffer-do` (rebases cleanly once 2.1 is in main).
5. Continue grilling on the remaining open questions.

### Tonight's stats

- 4 PRs merged into main (linear history)
- 5 PRs pushed for review
- 1 architecture grilling session (5 questions resolved)
- 5 architectural decisions saved to project memory
- 1 KNOWN-bug fix landed in main (the `allow_nullable_key = 1` MV issue)
- 1 reference doc added (legacy globals)
- 15 Phase 3 task files authored
- 14 edge tests added (was 2)

### What's still NOT done that's worth flagging

- **PRs are not opened in GitHub UI** — user opens via the `https://github.com/bagdaddy/testa/pull/new/<branch>` URLs. The 4 merged ones already show as merged from the GitHub side because the patches are in main.
- **Collector tests have not run locally** — `bun` not on PATH. Will run in CI when configured.
- **Bun-dependent tasks (1.2 migration runner, 1.6 FX, 1.5 consumer) deferred** — the routine should pick them up once the morning grilling clarifies cron-host / scheduling decisions.
- **Phase 4 + 5 task corpora not scoped** — would have been the next meta-task but I stopped to avoid over-running before user input on Phase 4's read-API specifics (CI bounds, stat-significance algorithms, etc.).

---

## 2026-05-06 (Wed) — overnight, after grilling session

### Context

User initiated `/grill-me` to align on architecture for the next-gen pixel + edge + collector platform competing with VWO/ABTasty on tracking reliability, redirects, and targeting. Five questions answered; user went to sleep with instruction "implement what you can with the information I gave you and I will answer more questions tomorrow when I wake up". Auto mode was enabled for autonomous progress.

### Five architectural decisions reached (saved to project memory)

Pointers in `~/.claude/projects/-Users-mantasbagdonas-projects-testa-platform/memory/MEMORY.md`. Highlights:

1. **Anti-flicker is customer SmartCode's job, not the pixel's.** Pixel signals readiness via `_testa.load()`. `window.Analytica.*` legacy globals are a frozen API.
2. **Redirect engine is in v1 scope, state-of-the-art.** SPA + Next.js compatibility, query-param fidelity, loop guard, cross-domain visitor stitching. Microtask-ordered monkey-patch.
3. **Pixel is the primary integration; edge worker is a thin gateway.** ~99% of customers integrate via the JS pixel. Edge-decided redirects/targeting are a premium CNAME-edge side offering, not the default.
4. **New audience targeting JSON schema.** Nestable `all`/`any`/`not` over discriminated `AudienceLeaf` rules covering Tier 1 + Tier 2 dimensions. Sandboxed expression language for `visitor.custom`. New reference doc: `docs/reference/audience-schema.md`.
5. **Tracking reliability via IndexedDB outbox + deterministic Redis Stream IDs.** UUIDv7 event IDs, force-flush on pagehide, dedup at the queue (no CH schema disruption). Reserved synthetic event `_pixel_health` for drop-rate observability.

User key framing: "It's not really V1. V1 is what we have now. Now we're trying to ship the best thing we can." So no MVP-tier compromises.

### Picked up + shipped (draft branches, PRs need to be opened by hand)

The local dev box doesn't have `gh` CLI; agent pushed branches and reported the URLs. User needs to open PRs from those URLs in the morning.

| Task | Branch | PR URL | Status |
|---|---|---|---|
| 1.1 ClickHouse schema files | `feat/1.1-clickhouse-schema` | https://github.com/bagdaddy/testa/pull/new/feat/1.1-clickhouse-schema | ✅ pushed |
| docs(architecture): grilling decisions | `docs/architecture-grilling-decisions` | https://github.com/bagdaddy/testa/pull/new/docs/architecture-grilling-decisions | ✅ pushed |
| 1.3 `@clickhouse/client` singleton | `feat/1.3-clickhouse-singleton` | https://github.com/bagdaddy/testa/pull/new/feat/1.3-clickhouse-singleton | ✅ pushed |

### What each PR contains

**`feat/1.1-clickhouse-schema` (2 commits)**
- `chore: green baseline` — fixes pre-existing typecheck + lint failures from the seed scaffolding (apps/edge tsconfig rootDir, apps/pixel tsconfig rootDir, apps/edge useless constructor, playwright workers field with `exactOptionalPropertyTypes`, `allowImportingTsExtensions` in base, biome auto-format pass on turbo.json + esbuild.config.mjs, generated pnpm-lock.yaml).
- `feat(collector): 1.1 ClickHouse schema files` — 9 numbered SQL migrations under `apps/collector/db/migrations/`. Smoke-tested live against CH 24.10. **Bug caught + fixed during smoke test:** the 5 materialized views need `SETTINGS allow_nullable_key = 1` because their `ORDER BY` includes the nullable `experiment_id` and `variation_id`. Reference doc updated to match (deviation noted in operational-notes block).

**`docs/architecture-grilling-decisions` (1 commit)**
- Updates `01-tracker.md`, `02-collector.md`, `03-data-model.md`, `05-rollout.md`, `event-shape.md`, `project-config-shape.md`. New `audience-schema.md`. Captures all 5 grilling decisions in the repo so the next routine cycle (and the human) sees them as the source of truth, not just in agent memory. Pre-existing typecheck/lint failures inherit from main; this PR doesn't introduce any. Will rebase clean once feat/1.1's chore commit lands.

**`feat/1.3-clickhouse-singleton` (2 commits)**
- Cherry-picks the chore baseline commit (so typecheck/lint pass standalone — when feat/1.1 lands on main, the cherry-picked commit becomes a no-op).
- `feat(collector): 1.3 ClickHouse client singleton` — `apps/collector/src/db/clickhouse.ts` with lazy init, `insertEvents`, `query`, `command`, `ping`, `close`, `__setClientForTests`. Test in `src/db/__tests__/clickhouse.test.ts` using `bun:test`, `it.skipIf` when no CH endpoint.

### Verification status per PR

- `pnpm -r typecheck`: ✅ clean on feat/1.1 + feat/1.3 (✗ on docs branch — inherits from main, fixes coming once chore lands).
- `pnpm lint`: ✅ clean on feat/1.1 + feat/1.3 (✗ on docs branch — same reason).
- `pnpm --filter @testa-platform/pixel test`, `apps/edge test`: ✅ pass.
- `pnpm --filter @testa-platform/collector test`: ⚠️ NOT RUN — `bun` missing on dev machine. Per AGENTS.md "Surface the missing tool to the human; do NOT silently skip." Need bun installed locally OR rely on CI to run collector tests.

### Blocked / open questions for next session

The user said they'd answer more grilling questions in the morning. The next questions in queue (ranked):

1. **Schema fields gaps for the events table.** `viewport_w` / `viewport_h`, `screen_w` / `screen_h`, `client_ts` vs `server_ts`, `tracker_version`, raw IP forwarding policy beyond the current "drop at edge" — none of these are in the wide events row today and most paid tools have at least viewport + tracker_version. Worth a question.
2. **Idempotency / deterministic Redis stream ID specifics.** I sketched a `<event_id_hash>-<seq>` scheme in the docs but Redis Streams require strictly monotonic IDs across the stream — the actual implementation has subtle edge cases. Need to confirm before 1.4.
3. **Hash function for consistent variation bucketing.** Currently `hash(visitor_id + experiment_id) mod 100`. What hash? murmur3? FNV-1a? Affects backwards compat with 3.6's existing buckets — visitors mid-experiment must keep the same variation if we cut over.
4. **Frequency capping / mutual exclusion across experiments.** Tier 2 audience dimension; mentioned in audience schema but the cookie-based persistence + interaction with `traffic_allocation` needs a design pass.
5. **Multi-tenancy / per-project rate limits + quotas.** For the collector and edge, how to defend against one customer's traffic spike DOS'ing others.
6. **`window.Analytica.*` exact inventory.** Current docs say "frozen API" but we need a complete enumeration from 3.6's script.js — names, types, when they're set. Could be a meta-task while we wait for grilling.
7. **Code-style preferences not yet captured:** error handling style (Result<T,E> vs throw?), logging stack (pino? OTel?), DI pattern (factory functions / constructor params / context object), how strict on immutability when wrapping mutable browser APIs (DOM mutation, history).
8. **Phase 3 (pixel) task corpus.** With the new posture (anti-flicker → SmartCode, redirect engine in scope, audience eval, IDB outbox, etc.), Phase 3 task files don't exist yet. Per AGENTS.md "Authoring future-phase tasks" the routine should write them next once the docs PR is merged.

### Tonight's queue items NOT done

- **1.6 FX rates sync + dictionary endpoint** — was on the queue but skipped: blocked-by 1.3 in spec; though I could pre-stage code, the FX module needs a Frankfurter API client + JSONEachRow internal endpoint + cron scheduling, which is non-trivial and benefits from explicit grilling on the cron host (cf-cron? bun setInterval? Sidecar?). Left for next session.
- **2.1 Hono router skeleton** — was on the queue but skipped: would have been productive but context budget was getting thin and I prioritized capturing the architectural decisions in the repo over more code that the user might want to redirect after morning grilling.
- **No PR creation via `gh`** — `gh` CLI not on PATH. User opens PRs from the GitHub URLs above.
- **No collector test execution** — `bun` not on PATH. Tests will run in CI.

### Recommended next steps for the user (in the morning)

1. Open the 3 draft PRs from the URLs above. Review the docs PR (most opinionated content); the 1.1 and 1.3 PRs are routine.
2. Decide stack order: feat/1.1 first (carries the chore baseline), then docs/architecture-grilling-decisions, then feat/1.3. Or merge feat/1.1, rebase the others.
3. Install `bun` locally if you want the collector test runner to work outside CI. (Or accept that CI is the only place collector tests run.)
4. Continue grilling — open questions in the list above. The biggest leverage ones are #1 (schema gaps), #6 (window.Analytica inventory), #7 (code-style preferences) since they unblock multiple future tasks.

### Routine instruction for resumed sessions

When resuming: read this file, read `~/.claude/projects/-Users-mantasbagdonas-projects-testa-platform/memory/MEMORY.md`, read the modified architecture docs in this branch, then pick up from "open questions" or the lowest-numbered pending unblocked task per `tasks/README.md`.
