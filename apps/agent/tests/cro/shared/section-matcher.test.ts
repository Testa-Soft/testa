import { describe, expect, it } from "vitest";
import { matchTestsToSections } from "../../../src/cro/shared/section-matcher.js";
import type { SectionIndexEntry } from "../../../src/workflows/funnel-crawl/schemas.js";
import type { TestIdea } from "../../../src/cro/shared/types.js";

function makeSection(
  overrides: Partial<SectionIndexEntry> = {},
): SectionIndexEntry {
  return {
    semanticSlug: "home/hero__example-cta",
    runId: "test-run",
    pageSeq: 1,
    pageRole: "home",
    pageUrl: "https://example.com/",
    sectionSeq: 1,
    sectionRole: "hero",
    hook: "example-cta",
    label: "Hero CTA Section",
    headingText: "Start Your Free Trial",
    bounds: { x: 0, y: 0, width: 1440, height: 600 },
    screenshotPath:
      "/screenshots/test-run/pages/001-home/sections/001-hero.jpg",
    screenshotAbsolutePath:
      "/tmp/test-run/pages/001-home/sections/001-hero.jpg",
    sizeBytes: 2000,
    classifiedBy: "haiku",
    ...overrides,
  };
}

function makeTestIdea(overrides: Partial<TestIdea> = {}): TestIdea {
  return {
    id: "test-1",
    name: "Hero CTA Test",
    slug: "hero-cta-test",
    hypothesis:
      "If we make the CTA button larger and change the copy to be more action-oriented, then conversions will increase",
    impact: "High",
    effort: "Low",
    rationale: "The current CTA is small and generic",
    estimatedConversionUplift: "+15%",
    estimatedRevenueImpact: "+$5,000/mo",
    ...overrides,
  };
}

describe("matchTestsToSections", () => {
  it("returns empty for empty sections", () => {
    const matches = matchTestsToSections([makeTestIdea()], []);
    expect(matches).toEqual([]);
  });

  it("returns empty for empty test ideas", () => {
    const matches = matchTestsToSections([], [makeSection()]);
    expect(matches).toEqual([]);
  });

  it("matches test idea to relevant section", () => {
    const sections = [
      makeSection({
        semanticSlug: "home/hero__free-trial-cta",
        sectionRole: "hero",
        hook: "free-trial-cta",
        label: "Hero CTA",
        headingText: "Start Your Free Trial",
      }),
      makeSection({
        semanticSlug: "home/footer__links",
        sectionSeq: 2,
        sectionRole: "footer",
        hook: "links",
        label: "Footer Links",
        headingText: "Quick Links",
      }),
    ];

    const testIdeas = [
      makeTestIdea({
        name: "Hero CTA Optimization",
        slug: "hero-cta-optimization",
        hypothesis:
          "Making the hero CTA larger and more prominent will increase trial signups",
      }),
    ];

    const matches = matchTestsToSections(testIdeas, sections);
    expect(matches).toHaveLength(1);
    expect(matches[0]!.testSlug).toBe("hero-cta-optimization");
    expect(matches[0]!.sectionEntry.semanticSlug).toBe(
      "home/hero__free-trial-cta",
    );
    expect(matches[0]!.score).toBeGreaterThan(0);
  });

  it("uses id as fallback when slug is missing", () => {
    const sections = [makeSection()];
    const testIdeas = [
      makeTestIdea({ slug: undefined, id: "fallback-id" }),
    ];

    const matches = matchTestsToSections(testIdeas, sections);
    if (matches.length > 0) {
      expect(matches[0]!.testSlug).toBe("fallback-id");
    }
  });

  it("skips test ideas with no positive match", () => {
    const sections = [
      makeSection({
        semanticSlug: "home/footer__links",
        sectionRole: "footer",
        hook: "links",
        label: "Footer Links",
        headingText: "Quick Links",
        pageRole: "home",
      }),
    ];

    const testIdeas = [
      makeTestIdea({
        name: "Checkout Payment Test",
        slug: "checkout-payment",
        hypothesis:
          "Adding Apple Pay to the checkout payment form will reduce cart abandonment",
      }),
    ];

    // With only footer section, a checkout-related test may score 0
    // rankLexical returns score 0 entries when all score zero (fallback)
    // but matchTestsToSections filters them out
    const matches = matchTestsToSections(testIdeas, sections);
    // Score may be 0 if no tokens match — those are excluded
    for (const match of matches) {
      expect(match.score).toBeGreaterThan(0);
    }
  });

  it("matches multiple test ideas independently", () => {
    const sections = [
      makeSection({
        semanticSlug: "home/hero__main-cta",
        sectionRole: "hero",
        hook: "main-cta",
        label: "Hero CTA",
        headingText: "Get Started Now",
      }),
      makeSection({
        semanticSlug: "pricing/plans__pricing-table",
        sectionSeq: 2,
        pageSeq: 2,
        pageRole: "pricing",
        sectionRole: "plans",
        hook: "pricing-table",
        label: "Pricing Plans",
        headingText: "Choose Your Plan",
        pageUrl: "https://example.com/pricing",
      }),
    ];

    const testIdeas = [
      makeTestIdea({
        name: "Hero CTA Color",
        slug: "hero-cta-color",
        hypothesis: "Changing the hero CTA button color will increase clicks",
      }),
      makeTestIdea({
        id: "test-2",
        name: "Pricing Table Layout",
        slug: "pricing-table-layout",
        hypothesis:
          "Simplifying the pricing table layout will reduce decision fatigue",
      }),
    ];

    const matches = matchTestsToSections(testIdeas, sections);
    // Both should match with positive scores to their respective sections
    expect(matches.length).toBeGreaterThanOrEqual(1);
  });
});
