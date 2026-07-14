import { describe, it, expect } from "vitest";
import { evaluateSite, majority, type RunMetrics } from "../../scripts/regression/evaluate.js";
import type { SiteSpec } from "../../scripts/regression/sites.js";

/**
 * Unit coverage for the regression GATE logic. The harness relies on this to
 * decide "regression: yes/no" during unattended/remote runs, so the gating
 * rules — baseline removals fail, quarantine suppresses, FIXED is surfaced,
 * additions are advisory, majority-of-K tolerates flake — must be pinned.
 */

const PERFECT_RUN: RunMetrics = {
  ok: true,
  pageCount: 10,
  durationMs: 60_000,
  offOriginUrls: [],
  hasTerminalOrSignup: true,
  reachedPathPattern: true,
  shape: ["checkout /checkout", "form /email", "landing /"],
};

function site(overrides: Partial<SiteSpec["expect"]> = {}): SiteSpec {
  return {
    name: "fixture",
    startUrl: "https://example.com",
    params: {},
    expect: {
      minPages: 3,
      sameOriginOnly: true,
      reachesTerminalOrSignup: true,
      maxDurationMs: 300_000,
      ...overrides,
    },
  };
}

const BASELINE = ["checkout /checkout", "form /email", "landing /"];

describe("majority", () => {
  it("requires a strict majority of true", () => {
    expect(majority([true, true, false])).toBe(true);
    expect(majority([true, false])).toBe(false); // tie is NOT a majority
    expect(majority([false, false, true])).toBe(false);
    expect(majority([true])).toBe(true);
  });
});

describe("evaluateSite — gate", () => {
  it("passes a clean run matching baseline", () => {
    const r = evaluateSite(site(), [PERFECT_RUN], BASELINE);
    expect(r.pass).toBe(true);
    expect(r.regressions).toEqual([]);
    expect(r.baselineAdded).toEqual([]);
  });

  it("FAILS when a baseline state is lost (fewer pages / lost terminal)", () => {
    const lostCheckout: RunMetrics = {
      ...PERFECT_RUN,
      shape: ["form /email", "landing /"], // dropped "checkout /checkout"
    };
    const r = evaluateSite(site(), [lostCheckout], BASELINE);
    expect(r.pass).toBe(false);
    expect(r.regressions.some((x) => x.includes("checkout /checkout"))).toBe(true);
  });

  it("FAILS a hard assertion: too few pages", () => {
    const thin: RunMetrics = { ...PERFECT_RUN, pageCount: 1 };
    const r = evaluateSite(site({ minPages: 3 }), [thin], BASELINE);
    expect(r.pass).toBe(false);
    expect(r.regressions.some((x) => x.includes("minPages"))).toBe(true);
  });

  it("FAILS on off-origin navigation when sameOriginOnly", () => {
    const offOrigin: RunMetrics = { ...PERFECT_RUN, offOriginUrls: ["https://evil.com/x"] };
    const r = evaluateSite(site(), [offOrigin], BASELINE);
    expect(r.regressions.some((x) => x.includes("sameOriginOnly"))).toBe(true);
  });

  it("treats NEW baseline states as advisory, not a regression", () => {
    const extra: RunMetrics = {
      ...PERFECT_RUN,
      shape: [...BASELINE, "upsell /upsell"],
    };
    const r = evaluateSite(site(), [extra], BASELINE);
    expect(r.pass).toBe(true);
    expect(r.baselineAdded).toEqual(["upsell /upsell"]);
  });

  it("tolerates a single bad run via majority-of-K", () => {
    const bad: RunMetrics = { ...PERFECT_RUN, ok: false, pageCount: 0, hasTerminalOrSignup: false };
    const r = evaluateSite(site(), [PERFECT_RUN, PERFECT_RUN, bad], BASELINE);
    expect(r.pass).toBe(true); // 2 of 3 good → majority holds
  });
});

describe("evaluateSite — quarantine (knownFailing)", () => {
  it("suppresses a quarantined hard-assertion failure (KNOWN, not regression)", () => {
    const noTerminal: RunMetrics = { ...PERFECT_RUN, hasTerminalOrSignup: false };
    const r = evaluateSite(
      site({ knownFailing: ["reachesTerminalOrSignup"] }),
      [noTerminal],
      BASELINE,
    );
    expect(r.pass).toBe(true);
    expect(r.regressions).toEqual([]);
    expect(r.knownFails.some((x) => x.includes("reachesTerminalOrSignup"))).toBe(true);
  });

  it("'baseline' wildcard quarantines ALL lost baseline states", () => {
    const lostTwo: RunMetrics = { ...PERFECT_RUN, shape: ["landing /"] };
    const r = evaluateSite(
      site({ knownFailing: ["reachesTerminalOrSignup", "baseline"] }),
      [lostTwo],
      BASELINE,
    );
    expect(r.pass).toBe(true);
    expect(r.knownFails.length).toBeGreaterThanOrEqual(2);
  });

  it("a NON-quarantined failure still fails even when others are quarantined", () => {
    const offAndThin: RunMetrics = {
      ...PERFECT_RUN,
      offOriginUrls: ["https://evil.com"],
      hasTerminalOrSignup: false,
    };
    const r = evaluateSite(
      site({ knownFailing: ["reachesTerminalOrSignup"] }),
      [offAndThin],
      BASELINE,
    );
    expect(r.pass).toBe(false);
    expect(r.regressions.some((x) => x.includes("sameOriginOnly"))).toBe(true);
  });

  it("reports FIXED when a quarantined check now passes", () => {
    // reachesTerminalOrSignup is quarantined but the run DOES reach a terminal.
    const r = evaluateSite(
      site({ knownFailing: ["reachesTerminalOrSignup"] }),
      [PERFECT_RUN],
      BASELINE,
    );
    expect(r.pass).toBe(true);
    expect(r.fixed).toContain("reachesTerminalOrSignup");
  });

  it("reports FIXED for a 'baseline' wildcard when all states return", () => {
    const r = evaluateSite(
      site({ knownFailing: ["baseline"] }),
      [PERFECT_RUN], // shape == baseline, no removals
      BASELINE,
    );
    expect(r.fixed.some((x) => x.startsWith("baseline"))).toBe(true);
  });
});
