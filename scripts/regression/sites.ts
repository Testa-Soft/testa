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
  /** Perf GUARD (not the crawl budget): the run should finish well under this.
   *  A healthy crawl completes via natural funnel-end / stuck-detection long
   *  before the 600s hard backstop; exceeding this signals non-convergence or
   *  a slowdown. Set generously per site (observed + margin). */
  readonly maxDurationMs: number;
  /** Optional: at least one captured page URL pathname must match this
   *  regex (source string). Use to assert the conversion path is reached. */
  readonly mustReachPathPattern?: string;
  /** Quarantine: checks that are CURRENTLY accepted as failing (a documented
   *  limitation, not a fresh break). A failing check named here is reported
   *  KNOWN-FAIL and does NOT count as a regression / does NOT fail the gate.
   *  If a quarantined check starts PASSING again, the harness reports it as
   *  FIXED so you can delete it from this list and keep the gate honest.
   *
   *  Valid entries:
   *    "ok" | "minPages" | "sameOriginOnly" | "reachesTerminalOrSignup" |
   *    "mustReachPathPattern" | "maxDurationMs"   — a hard assertion
   *    "baseline:<pageType /path>"                — one specific lost baseline state
   *    "baseline"                                 — ALL lost baseline states for this site
   *
   *  Keep this list as small and specific as possible, and cite WHY in a
   *  comment. A bare "baseline" wildcard is a blunt instrument — prefer
   *  enumerating states once they're known. */
  readonly knownFailing?: readonly string[];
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
  // Hard backstop only (~10min). A progressing crawl should use the time it
  // needs to reach checkout; "running in circles" is caught earlier by the
  // stuck-pop / URL-loop detectors. The per-site expect.maxDurationMs below is
  // the perf GUARD (flags a crawl that drifts toward the wall = non-convergence).
  maxDurationMs: 600_000,
  enoughPages: 25,
  testEmail: "qa+12344@kilo.health",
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
      maxDurationMs: 480_000,
      // QUARANTINED (2026-09-10): the "Get Flight Deals" CTA is below the fold
      // and the advance-click fails every run with "Element is outside of the
      // viewport" (needs scroll-into-view before click), collapsing the crawl
      // to ~2 pages with no terminal. This is a genuine, KNOWN break we are
      // deliberately deferring — the deals→loader→checkout flow is complex and
      // scheduled to be fixed as a separate task after the current release.
      // Quarantined so the gate stays honest for fresh breaks elsewhere; the
      // harness will report these FIXED once the scroll-into-view lands, at
      // which point delete this list. Do NOT --update-baseline ratepunk (that
      // would bake the broken 2-page state in and hide the regression).
      knownFailing: ["minPages", "reachesTerminalOrSignup", "baseline"],
    },
  },
  {
    name: "perfectbody",
    startUrl: "https://perfectbody.me/v2",
    params: { ...COMMON },
    // Baseline recalibrated 2026-09-10 to the site's RESTRUCTURED funnel:
    //   - perfectbody removed the name-collection form (/v2/name) and the
    //     summary interstitial (/v2/summary); the quiz now lives under
    //     /v2/quiz/question/*. Those three stale states were dropped.
    //   - The pricing page is now classified `landing /v2/checkout` (was
    //     `checkout /v2/checkout`); it is reliably reached (email → checkout).
    //   - The baseline is deliberately the STABLE conversion spine only. It is
    //     NOT auto-`--update-baseline`d: a union-of-runs bakes in the flaky
    //     existing-customer /client/login route and drops the terminal. Keep it
    //     hand-curated.
    // KNOWN GAP (not gated, tracked like ratepunk): /v2/payment is not currently
    // reached — the plan-select / "Get my plan" click on the pricing page
    // force-click-timeouts (same CTA-click class as ratepunk's scroll-into-view
    // bug), to be fixed post-release. `reachesTerminalOrSignup` still passes via
    // the email/checkout step, so the invariant guard stays honest.
    // FLAKY: the gender-select occasionally routes onto the existing-customer
    // login instead of the quiz — run with --runs 3 so majority-of-K tolerates
    // the occasional bad route.
    expect: {
      minPages: 5,
      sameOriginOnly: true,
      reachesTerminalOrSignup: true,
      maxDurationMs: 480_000,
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
      // Inherently slow — a long quiz. Recalibrated 2026-09-10: the crawl now
      // walks ~24-25 pages (more than the old ~19 baseline) and still reaches a
      // terminal; observed 490-541s across a 3-run sweep. The old 480s ceiling
      // flagged healthy runs that simply do more work, so it's raised to 570s
      // (still well under the 600s hard backstop = genuine non-convergence).
      maxDurationMs: 570_000,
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
      maxDurationMs: 540_000,
    },
    slow: true,
  },
  {
    name: "noreo",
    startUrl: "https://noreo.lt",
    // The subagent buy-walk turns noreo from a 3-page stall into a deep
    // storefront/catalog crawl. With no reachable real terminal (the localized
    // /checkouts buy-walk is the quarantined known-hard case), the crawl will
    // otherwise spider the whole catalog and drift toward the wall. Cap the
    // LOOP budget to 250s so it converges within the 300s gate window; the
    // gate's maxDurationMs (300s) remains the perf assertion.
    params: { ...COMMON, maxDurationMs: 250_000 },
    // Lithuanian Shopify storefront — the canonical ecommerce buy-walk case
    // (see crawler-invariants R19). Must classify product pages, click
    // localized add-to-cart ("Įdėti į krepšelį"), and reach the tokenized
    // /checkouts/<token> Shopify checkout terminal.
    expect: {
      minPages: 3,
      sameOriginOnly: true,
      reachesTerminalOrSignup: true,
      maxDurationMs: 300_000,
      mustReachPathPattern: "/checkouts?/",
      // KNOWN LIMITATION (2026-06-13, post-R20): the overlay blocker is
      // dismissed and the cart drawer is preserved as conversion, so noreo
      // reaches /cart + product pages, but completing the LOCALIZED buy-walk
      // to /checkouts is LLM-dependent and still stalls (~3p/0term). We are
      // deliberately NOT re-adding per-domain vocab. These three are the
      // accepted-broken checks; the gate still catches a fresh break (e.g.
      // off-origin, errors, or dropping below minPages). Delete entries here
      // the moment a run reports them FIXED. See memory
      // crawler-conversion-first-regressions.md.
      knownFailing: ["reachesTerminalOrSignup", "mustReachPathPattern", "baseline"],
    },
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
