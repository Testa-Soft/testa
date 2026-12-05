---
name: crawler-regression
description: >-
  Self-verifying CI gate for the funnel-crawl. Runs the crawler against the
  golden test sites (bioma, perfectbody, ratepunk, noreo, …), asserts pages /
  terminals / classifications against saved baselines, and returns a definitive
  REGRESSION: YES/NO verdict via exit code + a JSON verdict file. Invoke this
  on yourself BEFORE and AFTER any change under src/workflows/funnel-crawl/ —
  whenever you (or the user) need to gate progress on "did we regress?",
  "check the crawler", "run the regression", or "stop and check before
  continuing". Designed to be trusted unattended/remotely.
---

# Crawler Regression Gate

A **CI gate you run on yourself**. It re-crawls the golden sites, asserts the
result against saved baselines (lost a page? lost a terminal? went off-origin?
got slower? errored?), and produces ONE machine-checkable answer:
**`REGRESSION: YES` or `REGRESSION: NO`**, mirrored by the process exit code.

You are expected to run this **unattended** — the user dispatches work remotely
and is not watching. So **do not eyeball page counts and guess.** Run the gate,
read the exit code and the verdict JSON, and report the verdict it computed.
The harness does the asserting; your job is to invoke it and relay the result.

Wraps existing infrastructure — **do not reimplement crawling or scoring here.**

- Harness:    `scripts/regression-crawl.ts`  (runs crawls, scores, writes verdict, sets exit code)
- Gate logic: `scripts/regression/evaluate.ts`  (pure; unit-tested in `tests/scripts/regression-evaluate.test.ts`)
- Site specs: `scripts/regression/sites.ts`  (assertions + `knownFailing` quarantine)
- Baselines:  `scripts/regression/baseline/*.json`  (accepted `["pageType /path", …]` per site)
- Verdict:    `storage/regression-verdict.json`  (machine-readable result; gitignored)

> Slow, networked, costs API money (real Haiku crawls of live sites). Not a
> vitest test. Run it deliberately at checkpoints, not on every edit.

## The gate protocol (follow this exactly)

1. **Run the gate.** Capture the exit code — that is the source of truth.

   ```bash
   npx tsx scripts/regression-crawl.ts --sites bioma,noreo ; echo "EXIT=$?"
   ```

   - `EXIT=0` → **REGRESSION: NO** — gate passed, safe to proceed.
   - `EXIT=1` → **REGRESSION: YES** — gate failed, a real regression. STOP.
   - `EXIT=2` → harness error (bad args / no sites / crash). Not a verdict — fix and re-run.

2. **Read the verdict JSON** for the structured detail (don't parse stdout):

   ```bash
   cat storage/regression-verdict.json
   ```

   Shape:
   ```jsonc
   {
     "regression": false,                 // ← the verdict (mirrors exit 0/1)
     "sitesWithRegression": [],           // sites that failed the gate
     "sites": [{
       "site": "noreo",
       "pass": true,
       "pageCounts": [3],
       "regressions": [],                 // NON-quarantined failures → these fail the gate
       "knownFails": ["reachesTerminalOrSignup", "lost baseline state \"checkout /checkouts/\""],
       "fixed": [],                       // quarantined checks that now PASS → act on these
       "baselineAdded": [],               // new states (advisory — more coverage, fine)
       "errors": []
     }]
   }
   ```

3. **Report the verdict definitively.** Lead with `REGRESSION: YES` or
   `REGRESSION: NO`. Then per-site one-liners. Never report "looks fine" — report
   what the gate decided.

## Which sites to run

```bash
# Targeted checkpoint — only sites your change could affect (fastest; prefer this)
npx tsx scripts/regression-crawl.ts --sites bioma,noreo

# Full default sweep — all non-slow golden sites
npx tsx scripts/regression-crawl.ts

# Flaky site — majority-of-3 vote absorbs LLM non-determinism (perfectbody)
npx tsx scripts/regression-crawl.ts --sites perfectbody --runs 3
```

Default sweep sites (`sites.ts`, `slow` excluded): **ratepunk, perfectbody,
bioma, noreo, soclegis**. `tryholo` is `slow:true` — add `--sites tryholo`
only for a full sweep. A full sweep is 10–25 min; a `--sites` subset is the
right checkpoint granularity. Pick sites your change plausibly touches, and
when unsure run the full default sweep.

## How the gate decides (so you can trust it)

Each check passes if a **majority of K runs** satisfy it — one bad LLM route
won't flip the verdict (raise K with `--runs 3` for flaky sites).

**Fails the gate (→ `regression: true`, exit 1):**
- a hard assertion in `sites.ts > expect` fails: `minPages`, `sameOriginOnly`,
  `reachesTerminalOrSignup`, `mustReachPathPattern`, `maxDurationMs`, or runs errored;
- **a baseline state is lost** — a `"pageType /path"` the baseline has that this
  run no longer reaches (fewer pages / a lost terminal / a lost classification).
  This is the core regression signal and it now fails the gate.

**Does NOT fail the gate:**
- **`knownFails`** — checks listed in a site's `knownFailing` quarantine in
  `sites.ts`. These are documented, accepted limitations, not fresh breaks
  (e.g. noreo's localized Shopify buy-walk to `/checkouts` is LLM-dependent and
  stalls — see memory `crawler-conversion-first-regressions.md`). Report them,
  but they do not mean "regression".
- **`baselineAdded`** — new states (extra coverage). Advisory only.

**Act on `fixed`:** a quarantined check that now PASSES. If the verdict lists
`fixed` for a site, a documented limitation is resolved — **delete that entry
from `knownFailing` in `sites.ts`** (and, if it's a `"baseline"` entry, capture
the now-richer baseline) so the gate keeps guarding it. Mention this to the user.

## When the gate fails (REGRESSION: YES)

Do **not** proceed with or commit the change. Then:

1. **Identify the offender** from `sitesWithRegression` + each site's `regressions`.
2. **Rule out flake**: re-run that site alone with `--runs 3`. If it now passes,
   it was non-determinism, not a regression — note it and proceed with caution.
3. **Confirm it's new**: was this site/check passing before your change? If you
   have a clean before-snapshot (run the gate *before* editing), compare. If a
   check is failing that the memory note already documents as broken, it should
   already be in `knownFailing` — if it isn't, that's a real regression to fix.
4. **Inspect artifacts**: manifests under `storage/screenshots/{site}-*/`, and
   the `errors` array in the verdict.
5. **Read before fixing**: `docs/architecture-invariants.md` and the crawler
   invariants memory. The load-bearing crawler surface breaks subtly — fixing
   one site by breaking another is the documented #1 failure mode here.

## Accepting a new baseline (deliberate, verified improvements only)

Only when output changed **on purpose and is verifiably better**:

```bash
npx tsx scripts/regression-crawl.ts --update-baseline --sites <name>
```

This rewrites `scripts/regression/baseline/<name>.json` and does NOT fail on
diffs. **Review the baseline git diff before committing** — an accidental
`--update-baseline` silently launders a regression into the accepted state.

## Adding or tuning a site

Edit `scripts/regression/sites.ts` (`SITES` + `SiteExpectation`). Keep
expectations **invariant-style** (floors/ceilings/targets), never exact counts —
the crawler's LLM tiers are non-deterministic. Capture its baseline with
`--update-baseline --sites <name>` and review the JSON. To quarantine a known
limitation, add the check key (or `"baseline"`) to that site's `knownFailing`
with a comment citing why. If you change the gate logic in
`scripts/regression/evaluate.ts`, update `tests/scripts/regression-evaluate.test.ts`
and run `npx vitest run tests/scripts/regression-evaluate.test.ts` — the gate
must stay trustworthy.
