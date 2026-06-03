/**
 * Golden-site specs for the funnel-crawl regression harness.
 *
 * Expectations are deliberately INVARIANT-style, not exact counts — the
 * crawler's LLM tiers are non-deterministic, so "reaches a terminal or
 * signup" / "stays on-origin" / "captures >= N pages within T seconds"
 * are stable across runs where "exactly 27 pages" is not.
 *
 * The harness runs each site K times and requires a MAJORITY of runs to
 * satisfy each assertion (see scripts/regression-crawl.ts).
 */

export interface SiteExpectation {
  /** Minimum distinct pages captured (lower bound, generous). */
  readonly minPages: number;
  /** No captured page may be off the start site (per url-policy). */
  readonly sameOriginOnly: boolean;
  /** At least one captured page is a checkout/payment terminal OR a
   *  login/signup page. Omit (undefined) for sites with no such endpoint
   *  (e.g. a small brochure site). */
  readonly reachesTerminalOrSignup?: boolean;
  /** Hard wall-clock budget for a single run. Fails if exceeded — guards
   *  against changes that make crawling slower. */
  readonly maxDurationMs: number;
  /** Optional: at least one captured page URL pathname must match this
   *  regex (source string). Use to assert the conversion path is reached. */
  readonly mustReachPathPattern?: string;
}

export interface SiteSpec {
  readonly name: string;
  readonly startUrl: string;
  readonly params: Readonly<Record<string, unknown>>;
  readonly expect: SiteExpectation;
  /** Drop from the default run set (still runnable via --sites). Use for
   *  slow/flaky sites you only want in full sweeps. */
  readonly slow?: boolean;
}

const COMMON = {
  maxPages: 40,
  maxDurationMs: 300_000,
  enoughPages: 25,
  testEmail: "mantas.bagdonas@testa-soft.com",
} as const;

// Thresholds calibrated against a baseline sweep (2026-06-03, Haiku):
//   bioma 19p/248s (reaches /checkout) · ratepunk 6p/98s (currently off-origin)
//   perfectbody 2p/33s (flaked onto /myplan login) · soclegis 3p/22s
// minPages/maxDurationMs are floors/ceilings with margin so they don't
// false-alarm; sameOriginOnly + reachesTerminalOrSignup are TARGETS that the
// in-flight off-origin/dialog/Sonnet fixes must make pass.
export const SITES: readonly SiteSpec[] = [
  {
    name: "ratepunk",
    startUrl: "https://ratepunk.com",
    params: { ...COMMON },
    expect: {
      minPages: 3,
      sameOriginOnly: true, // TARGET: off-origin fix must close chromewebstore/google wandering
      reachesTerminalOrSignup: true,
      maxDurationMs: 240_000,
    },
  },
  {
    name: "perfectbody",
    startUrl: "https://perfectbody.me/v2",
    params: { ...COMMON },
    // FLAKY: the landing's gender-select sometimes routes Tier-2 onto the
    // existing-customer "Access My Plan" → /myplan login (2 pages). minPages
    // here is the correct aspiration; run this site with --runs 3 so the
    // majority-of-K vote tolerates the occasional bad route until the
    // wrong-CTA determinism is fixed.
    expect: {
      minPages: 5,
      sameOriginOnly: true,
      reachesTerminalOrSignup: true,
      maxDurationMs: 240_000,
    },
  },
  {
    name: "bioma",
    startUrl: "https://bioma.health/weight-loss",
    params: { ...COMMON },
    expect: {
      minPages: 5,
      sameOriginOnly: true,
      reachesTerminalOrSignup: true,
      maxDurationMs: 320_000, // inherently slow — ~19 pages through a long quiz
    },
  },
  {
    name: "tryholo",
    startUrl: "https://tryholo.ai",
    params: { ...COMMON },
    expect: {
      minPages: 4,
      sameOriginOnly: true,
      reachesTerminalOrSignup: true,
      maxDurationMs: 360_000,
    },
    slow: true,
  },
  {
    name: "soclegis",
    startUrl: "https://soclegis.lt",
    params: { ...COMMON, maxPages: 20, enoughPages: 12 },
    expect: {
      minPages: 2, // small brochure site; baseline captured 3
      sameOriginOnly: true,
      // no checkout/signup expected
      maxDurationMs: 120_000,
    },
  },
];

export function selectSites(names?: readonly string[]): readonly SiteSpec[] {
  if (names && names.length > 0) {
    const set = new Set(names.map((n) => n.toLowerCase()));
    return SITES.filter((s) => set.has(s.name.toLowerCase()));
  }
  // Default sweep excludes sites flagged slow.
  return SITES.filter((s) => !s.slow);
}
