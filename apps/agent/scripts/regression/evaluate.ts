/**
 * Pure pass/fail evaluation for the funnel-crawl regression gate.
 *
 * Extracted from the harness so it can be unit-tested in isolation — the
 * harness itself runs `main()` on import (slow, networked), so the gating
 * logic that decides "regression: yes/no" lives here where vitest can assert
 * it deterministically. If this is wrong, every unattended verdict is wrong.
 */
import type { SiteSpec } from './sites.js';

/** The per-run metrics the evaluator needs (a structural subset of the
 *  harness's RunResult, so RunResult[] is assignable here). */
export interface RunMetrics {
  readonly ok: boolean;
  readonly pageCount: number;
  readonly durationMs: number;
  readonly offOriginUrls: readonly string[];
  readonly hasTerminalOrSignup: boolean;
  readonly reachedPathPattern: boolean;
  /** Sorted unique "pageType /path" tuples captured this run. */
  readonly shape: readonly string[];
}

export interface CheckVerdict {
  readonly key: string;
  readonly label: string;
  readonly passed: boolean;
  /** In the site's `knownFailing` quarantine — failure is accepted, not a regression. */
  readonly known: boolean;
}

export interface SiteEvaluation {
  /** True iff there are zero NON-quarantined failures (i.e. no new regression). */
  readonly pass: boolean;
  /** Failed checks that are NOT quarantined → these fail the gate. */
  readonly regressions: readonly string[];
  /** Failed checks that ARE quarantined → reported, but don't fail the gate. */
  readonly knownFails: readonly string[];
  /** Quarantined checks that now PASS → delete them from `knownFailing`. */
  readonly fixed: readonly string[];
  /** New baseline states observed this run (advisory: more coverage, not a regression). */
  readonly baselineAdded: readonly string[];
}

/** A site assertion passes if a MAJORITY of K runs satisfy it (tolerant of
 *  the crawler's LLM non-determinism). */
export function majority(flags: readonly boolean[]): boolean {
  const yes = flags.filter(Boolean).length;
  return yes * 2 > flags.length;
}

export function evaluateSite(
  site: SiteSpec,
  runs: readonly RunMetrics[],
  baseline: readonly string[] | null,
): SiteEvaluation {
  const e = site.expect;
  const quarantine = new Set(e.knownFailing ?? []);
  const isKnown = (key: string): boolean =>
    quarantine.has(key) || (key.startsWith('baseline:') && quarantine.has('baseline'));

  // ─── Hard assertions (each passes if a MAJORITY of K runs satisfy it) ───
  const raw: ReadonlyArray<{ key: string; label: string; passed: boolean }> = [
    { key: 'ok', label: 'majority of runs errored', passed: majority(runs.map((r) => r.ok)) },
    {
      key: 'minPages',
      label: `minPages >= ${e.minPages} (got ${runs.map((r) => r.pageCount).join('/')})`,
      passed: majority(runs.map((r) => r.pageCount >= e.minPages)),
    },
    ...(e.sameOriginOnly
      ? [
          {
            key: 'sameOriginOnly',
            label: `sameOriginOnly (off-origin e.g. ${runs
              .flatMap((r) => r.offOriginUrls)
              .slice(0, 3)
              .join(', ')})`,
            passed: majority(runs.map((r) => r.offOriginUrls.length === 0)),
          },
        ]
      : []),
    ...(e.reachesTerminalOrSignup
      ? [
          {
            key: 'reachesTerminalOrSignup',
            label: 'reachesTerminalOrSignup',
            passed: majority(runs.map((r) => r.hasTerminalOrSignup)),
          },
        ]
      : []),
    ...(e.mustReachPathPattern
      ? [
          {
            key: 'mustReachPathPattern',
            label: `mustReachPathPattern /${e.mustReachPathPattern}/`,
            passed: majority(runs.map((r) => r.reachedPathPattern)),
          },
        ]
      : []),
    {
      key: 'maxDurationMs',
      label: `maxDurationMs <= ${e.maxDurationMs} (got ${runs.map((r) => r.durationMs).join('/')})`,
      passed: majority(runs.map((r) => r.durationMs <= e.maxDurationMs)),
    },
  ];

  // ─── Baseline-shape diff — removals GATE, additions are advisory ───
  // A removed state = a "pageType /path" we used to capture and no longer do
  // (fewer pages / a lost terminal / a lost classification). That is the core
  // regression signal, so each removal is a failing check (subject to the
  // site's `knownFailing` quarantine). Additions are extra coverage → advisory.
  const observed = [...new Set(runs.flatMap((r) => r.shape))].sort();
  const baseSet = new Set(baseline ?? []);
  const obsSet = new Set(observed);
  const baselineAdded = observed.filter((s) => !baseSet.has(s));
  const removed = (baseline ?? []).filter((s) => !obsSet.has(s));

  const checks: readonly CheckVerdict[] = [
    ...raw.map((c) => ({ ...c, known: isKnown(c.key) })),
    ...removed.map((s) => ({
      key: `baseline:${s}`,
      label: `lost baseline state "${s}"`,
      passed: false,
      known: isKnown(`baseline:${s}`),
    })),
  ];

  const regressions = checks.filter((c) => !c.passed && !c.known).map((c) => c.label);
  const knownFails = checks.filter((c) => !c.passed && c.known).map((c) => c.label);

  // ─── FIXED detection — a quarantined check that now passes ───
  // Keeps the `knownFailing` list honest: surfaces the moment a documented
  // limitation is resolved so the dev deletes the stale quarantine entry.
  const passedKeys = new Set(checks.filter((c) => c.passed).map((c) => c.key));
  const fixed: string[] = [];
  for (const k of quarantine) {
    if (k === 'baseline') {
      if (removed.length === 0 && (baseline?.length ?? 0) > 0) {
        fixed.push('baseline (all baseline states reached again)');
      }
    } else if (k.startsWith('baseline:')) {
      if (!removed.includes(k.slice('baseline:'.length))) fixed.push(k);
    } else if (passedKeys.has(k)) {
      fixed.push(k);
    }
  }

  return { pass: regressions.length === 0, regressions, knownFails, fixed, baselineAdded };
}
