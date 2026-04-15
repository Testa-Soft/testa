import { describe, expect, it } from "vitest";
import {
  rankLexical,
  scoreSection,
  tokenize,
} from "../../../../src/workflows/funnel-crawl/search/lexical-rank.js";
import type { SectionIndexEntry } from "../../../../src/workflows/funnel-crawl/schemas.js";

// ─── Fixtures ───

function makeEntry(
  overrides: Partial<SectionIndexEntry> = {},
): SectionIndexEntry {
  return {
    semanticSlug: "home/section__example",
    runId: "test-run",
    pageSeq: 1,
    pageRole: "home",
    pageUrl: "https://example.com/",
    sectionSeq: 1,
    sectionRole: "section",
    hook: "example",
    label: "Example Section",
    headingText: "Example Heading",
    bounds: { x: 0, y: 0, width: 1000, height: 500 },
    screenshotPath: "/screenshots/test-run/pages/001-home/sections/001-example.jpg",
    screenshotAbsolutePath: "/tmp/test-run/pages/001-home/sections/001-example.jpg",
    sizeBytes: 1234,
    classifiedBy: "fallback",
    ...overrides,
  };
}

// ─── tokenize ───

describe("tokenize", () => {
  it("returns empty for empty/null/undefined input", () => {
    expect(tokenize("")).toEqual([]);
    expect(tokenize(null)).toEqual([]);
    expect(tokenize(undefined)).toEqual([]);
  });

  it("lowercases and splits on non-alnum", () => {
    expect(tokenize("Hello World")).toEqual(["hello", "world"]);
    expect(tokenize("Free-Trial CTA")).toEqual(["free", "trial", "cta"]);
    expect(tokenize("hero__section")).toEqual(["hero", "section"]);
  });

  it("drops stopwords", () => {
    expect(tokenize("the hero of the page")).toEqual(["hero", "page"]);
    expect(tokenize("in and for or to")).toEqual([]);
  });

  it("drops tokens shorter than 2 chars", () => {
    expect(tokenize("a big x y thing")).toEqual(["big", "thing"]);
  });

  it("deduplicates repeated tokens", () => {
    expect(tokenize("hero hero hero")).toEqual(["hero"]);
    expect(tokenize("pricing plan pricing")).toEqual(["pricing", "plan"]);
  });

  it("handles punctuation and symbols", () => {
    expect(tokenize("hero!!!, section???")).toEqual(["hero", "section"]);
    expect(tokenize("$$$ price $$$")).toEqual(["price"]);
  });
});

// ─── scoreSection ───

describe("scoreSection", () => {
  it("returns 0 for empty query tokens", () => {
    const entry = makeEntry({ headingText: "Hero Section" });
    expect(scoreSection([], entry)).toBe(0);
  });

  it("returns 0 when no tokens match", () => {
    const entry = makeEntry({
      headingText: "About Us",
      label: "Learn More",
      pageRole: "about",
      sectionRole: "content",
      hook: "story",
      pageUrl: "https://example.com/about",
    });
    expect(scoreSection(["pricing", "checkout"], entry)).toBe(0);
  });

  it("weights headingText most heavily (×3)", () => {
    const entry = makeEntry({
      headingText: "Pricing Plans",
      label: "Something Else",
      pageRole: "other",
      sectionRole: "misc",
      hook: "none",
      pageUrl: "https://example.com/other",
    });
    // "pricing" appears only in headingText → weight 3
    expect(scoreSection(["pricing"], entry)).toBe(3);
  });

  it("weights label at 2", () => {
    const entry = makeEntry({
      headingText: "Other",
      label: "Pricing Button",
      pageRole: "other",
      sectionRole: "misc",
      hook: "none",
      pageUrl: "https://example.com/other",
    });
    expect(scoreSection(["pricing"], entry)).toBe(2);
  });

  it("weights pageRole at 2 and sectionRole at 2", () => {
    const entry = makeEntry({
      headingText: "Other",
      label: "Other",
      pageRole: "pricing",
      sectionRole: "hero",
      hook: "none",
      pageUrl: "https://example.com/other",
    });
    expect(scoreSection(["pricing"], entry)).toBe(2);
    expect(scoreSection(["hero"], entry)).toBe(2);
  });

  it("weights pageUrl path tokens at 1", () => {
    const entry = makeEntry({
      headingText: "Other",
      label: "Other",
      pageRole: "other",
      sectionRole: "misc",
      hook: "none",
      pageUrl: "https://example.com/pricing/plans",
    });
    expect(scoreSection(["pricing"], entry)).toBe(1);
    expect(scoreSection(["plans"], entry)).toBe(1);
  });

  it("weights hook at 1", () => {
    const entry = makeEntry({
      headingText: "Other",
      label: "Other",
      pageRole: "other",
      sectionRole: "misc",
      hook: "pricing",
      pageUrl: "https://example.com/other",
    });
    expect(scoreSection(["pricing"], entry)).toBe(1);
  });

  it("accumulates weights when token appears in multiple fields", () => {
    const entry = makeEntry({
      headingText: "Pricing",
      label: "Pricing CTA",
      pageRole: "pricing",
      sectionRole: "hero",
      hook: "pricing",
      pageUrl: "https://example.com/pricing",
    });
    // 3 (heading) + 2 (label) + 2 (pageRole) + 1 (pageUrl) + 1 (hook) = 9
    expect(scoreSection(["pricing"], entry)).toBe(9);
  });

  it("sums across multiple query tokens", () => {
    const entry = makeEntry({
      headingText: "Hero Section",
      label: "Get Started",
      pageRole: "home",
      sectionRole: "hero",
      hook: "cta",
      pageUrl: "https://example.com/",
    });
    // "hero": heading(3) + sectionRole(2) = 5
    // "cta": hook(1) = 1
    expect(scoreSection(["hero", "cta"], entry)).toBe(6);
  });
});

// ─── rankLexical ───

describe("rankLexical", () => {
  it("returns empty array when sections is empty", () => {
    expect(rankLexical("anything", [], 3)).toEqual([]);
  });

  it("returns empty array when topK is 0 or negative", () => {
    const entries = [makeEntry()];
    expect(rankLexical("anything", entries, 0)).toEqual([]);
    expect(rankLexical("anything", entries, -1)).toEqual([]);
  });

  it("clamps topK to sections.length", () => {
    const entries = [
      makeEntry({ semanticSlug: "home/section__a", sectionSeq: 1 }),
      makeEntry({ semanticSlug: "home/section__b", sectionSeq: 2 }),
    ];
    const results = rankLexical("whatever", entries, 10);
    expect(results).toHaveLength(2);
  });

  it("returns top K entries in manifest order when nothing matches", () => {
    const entries = [
      makeEntry({ semanticSlug: "home/section__a", sectionSeq: 1 }),
      makeEntry({ semanticSlug: "home/section__b", sectionSeq: 2 }),
      makeEntry({ semanticSlug: "home/section__c", sectionSeq: 3 }),
    ];
    const results = rankLexical("unrelated query zxcvbn", entries, 2);
    expect(results).toHaveLength(2);
    expect(results[0]!.semanticSlug).toBe("home/section__a");
    expect(results[1]!.semanticSlug).toBe("home/section__b");
    expect(results[0]!.score).toBe(0);
    expect(results[0]!.rank).toBe(1);
    expect(results[1]!.rank).toBe(2);
  });

  it("ranks the best semantic match first", () => {
    const entries = [
      makeEntry({
        semanticSlug: "home/section__about",
        headingText: "About Us",
        pageRole: "about",
        sectionSeq: 1,
      }),
      makeEntry({
        semanticSlug: "pricing/section__hero",
        headingText: "Pricing Plans",
        pageRole: "pricing",
        sectionRole: "hero",
        sectionSeq: 2,
      }),
      makeEntry({
        semanticSlug: "home/section__hero",
        headingText: "Welcome Home",
        pageRole: "home",
        sectionRole: "hero",
        sectionSeq: 3,
      }),
    ];
    const results = rankLexical("pricing hero", entries, 3);
    // pricing entry scores highest: pricing(3+2) + hero(2) = 7
    expect(results[0]!.semanticSlug).toBe("pricing/section__hero");
    expect(results[0]!.rank).toBe(1);
    expect(results[0]!.score).toBeGreaterThan(results[1]!.score);
  });

  it("assigns contiguous ranks starting at 1", () => {
    const entries = [
      makeEntry({
        semanticSlug: "home/section__a",
        headingText: "hero",
        sectionSeq: 1,
      }),
      makeEntry({
        semanticSlug: "home/section__b",
        headingText: "pricing",
        sectionSeq: 2,
      }),
      makeEntry({
        semanticSlug: "home/section__c",
        headingText: "faq",
        sectionSeq: 3,
      }),
    ];
    const results = rankLexical("hero pricing faq", entries, 3);
    expect(results.map((r) => r.rank)).toEqual([1, 2, 3]);
  });

  it("breaks ties by pageSeq then sectionSeq", () => {
    const entries = [
      makeEntry({
        semanticSlug: "home/section__later",
        headingText: "Hero",
        pageSeq: 2,
        sectionSeq: 5,
      }),
      makeEntry({
        semanticSlug: "home/section__earlier",
        headingText: "Hero",
        pageSeq: 1,
        sectionSeq: 10,
      }),
      makeEntry({
        semanticSlug: "home/section__same-page-earlier",
        headingText: "Hero",
        pageSeq: 1,
        sectionSeq: 3,
      }),
    ];
    const results = rankLexical("hero", entries, 3);
    // All have equal heading score, so pageSeq then sectionSeq wins.
    expect(results[0]!.semanticSlug).toBe("home/section__same-page-earlier");
    expect(results[1]!.semanticSlug).toBe("home/section__earlier");
    expect(results[2]!.semanticSlug).toBe("home/section__later");
  });

  it("populates screenshotUrl from entry.screenshotPath", () => {
    const entries = [
      makeEntry({
        semanticSlug: "home/section__hero",
        headingText: "Hero",
        screenshotPath: "/screenshots/test-run/pages/001-home/sections/001-hero.jpg",
      }),
    ];
    const results = rankLexical("hero", entries, 1);
    expect(results[0]!.screenshotUrl).toBe(
      "/screenshots/test-run/pages/001-home/sections/001-hero.jpg",
    );
  });

  it("handles very long queries gracefully", () => {
    const entries = [
      makeEntry({ semanticSlug: "home/section__hero", headingText: "Hero" }),
    ];
    const longQuery = "hero ".repeat(1000);
    const results = rankLexical(longQuery, entries, 1);
    expect(results).toHaveLength(1);
    expect(results[0]!.score).toBeGreaterThan(0);
  });

  it("handles large section arrays", () => {
    const entries: SectionIndexEntry[] = [];
    for (let i = 0; i < 500; i++) {
      entries.push(
        makeEntry({
          semanticSlug: `home/section__n${i}`,
          sectionSeq: i + 1,
          headingText: i === 250 ? "matching heading" : "unrelated",
        }),
      );
    }
    const results = rankLexical("matching", entries, 3);
    expect(results[0]!.semanticSlug).toBe("home/section__n250");
    expect(results[0]!.score).toBeGreaterThan(0);
  });

  it("is stable: same inputs produce same outputs", () => {
    const entries = [
      makeEntry({ semanticSlug: "home/section__a", headingText: "hero" }),
      makeEntry({ semanticSlug: "home/section__b", headingText: "pricing" }),
    ];
    const a = rankLexical("hero pricing", entries, 2);
    const b = rankLexical("hero pricing", entries, 2);
    expect(a.map((r) => r.semanticSlug)).toEqual(
      b.map((r) => r.semanticSlug),
    );
  });
});
