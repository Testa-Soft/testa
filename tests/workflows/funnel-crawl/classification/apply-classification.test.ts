import { describe, expect, it } from "vitest";
import {
  applyClassification,
  derivePageRoleFromUrl,
  deriveSectionRoleFromLabel,
  deriveHookFromLabel,
} from "../../../../src/workflows/funnel-crawl/classification/apply-classification.js";
import { SemanticSlugAllocator } from "../../../../src/workflows/funnel-crawl/classification/semantic-slug.js";
import type {
  RawPageRecord,
  RawSectionRecord,
} from "../../../../src/workflows/funnel-crawl/schemas.js";
import type { ClassifyLlmPage } from "../../../../src/workflows/funnel-crawl/classification/llm-schemas.js";

function makeSection(overrides: Partial<RawSectionRecord> = {}): RawSectionRecord {
  return {
    seq: 1,
    slug: "section_1",
    label: "section 1",
    tag: "section",
    headingText: undefined,
    bounds: { x: 0, y: 0, width: 1280, height: 500 },
    elementCount: 10,
    screenshotPath: "pages/001-home/sections/001-section_1.jpg",
    screenshotAbsolutePath:
      "/tmp/runs/test/pages/001-home/sections/001-section_1.jpg",
    sizeBytes: 10_000,
    ...overrides,
  };
}

function makePage(overrides: Partial<RawPageRecord> = {}): RawPageRecord {
  return {
    seq: 1,
    url: "https://example.com/",
    title: "Example",
    pageType: "landing",
    pathString: "example.com",
    depth: 0,
    isTerminal: false,
    reasoning: "start",
    fullPageScreenshot: "pages/001-home/full.jpg",
    fullPageScreenshotAbsolutePath: "/tmp/runs/test/pages/001-home/full.jpg",
    fullPageSizeBytes: 100_000,
    sections: [],
    actions: [],
    capturedAt: new Date().toISOString(),
    ...overrides,
  };
}

describe("derivePageRoleFromUrl", () => {
  it("returns 'home' for root paths", () => {
    expect(derivePageRoleFromUrl("https://example.com/")).toBe("home");
  });

  it("uses the last path segment for nested paths", () => {
    expect(derivePageRoleFromUrl("https://example.com/pricing")).toBe(
      "pricing",
    );
    expect(derivePageRoleFromUrl("https://example.com/products/acme")).toBe(
      "acme",
    );
  });

  it("sanitizes segment into lowercase slug", () => {
    expect(derivePageRoleFromUrl("https://example.com/Pricing-Plans")).toBe(
      "pricing-plans",
    );
  });

  it("returns 'home' on invalid URL", () => {
    expect(derivePageRoleFromUrl("not a url")).toBe("home");
  });
});

describe("deriveSectionRoleFromLabel", () => {
  it("matches hero when label contains 'hero'", () => {
    expect(
      deriveSectionRoleFromLabel(
        makeSection({ label: "Hero section", headingText: "Welcome" }),
      ),
    ).toBe("hero");
  });

  it("matches how_it_works", () => {
    expect(
      deriveSectionRoleFromLabel(
        makeSection({ label: "How it works", headingText: "Process" }),
      ),
    ).toBe("how_it_works");
  });

  it("matches pricing", () => {
    expect(
      deriveSectionRoleFromLabel(
        makeSection({ label: "Pricing plans", headingText: "Pricing" }),
      ),
    ).toBe("pricing");
  });

  it("matches testimonials", () => {
    expect(
      deriveSectionRoleFromLabel(
        makeSection({ label: "Reviews", headingText: "What users say" }),
      ),
    ).toBe("testimonials");
  });

  it("matches faq", () => {
    expect(
      deriveSectionRoleFromLabel(
        makeSection({ label: "FAQ", headingText: "Questions" }),
      ),
    ).toBe("faq");
  });

  it("falls back to 'content' when nothing matches", () => {
    expect(
      deriveSectionRoleFromLabel(
        makeSection({ label: "mystery block", headingText: undefined }),
      ),
    ).toBe("content");
  });
});

describe("deriveHookFromLabel", () => {
  it("uses heading text when present", () => {
    expect(
      deriveHookFromLabel(
        makeSection({ headingText: "Free trial", label: "fallback" }),
      ),
    ).toBe("free_trial");
  });

  it("uses label when heading is absent", () => {
    expect(
      deriveHookFromLabel(
        makeSection({ headingText: undefined, label: "Hero banner" }),
      ),
    ).toBe("hero_banner");
  });

  it("uses seq when label and heading are both empty", () => {
    expect(
      deriveHookFromLabel(
        makeSection({ seq: 7, headingText: undefined, label: "" }),
      ),
    ).toBe("seq-7");
  });
});

describe("applyClassification — fallback path", () => {
  it("returns full fallback when llmPage is null", () => {
    const allocator = new SemanticSlugAllocator();
    const page = makePage({
      url: "https://example.com/pricing",
      sections: [
        makeSection({ seq: 1, label: "Hero", headingText: "Welcome" }),
        makeSection({ seq: 2, label: "Pricing", headingText: "Plans" }),
      ],
    });

    const result = applyClassification(page, null, allocator);

    expect(result.page.classifiedBy).toBe("fallback");
    expect(result.page.pageRole).toBe("pricing");
    expect(result.page.sections).toHaveLength(2);
    expect(result.page.sections[0]!.classifiedBy).toBe("fallback");
    expect(result.page.sections[0]!.sectionRole).toBe("hero");
    expect(result.page.sections[0]!.semanticSlug).toBe(
      "pricing/hero__welcome",
    );
    expect(result.page.sections[1]!.sectionRole).toBe("pricing");
    expect(result.page.sections[1]!.semanticSlug).toBe(
      "pricing/pricing__plans",
    );
    expect(result.fallbackSectionCount).toBe(2);
  });
});

describe("applyClassification — happy path", () => {
  it("returns haiku classification when llmPage covers all sections", () => {
    const allocator = new SemanticSlugAllocator();
    const page = makePage({
      url: "https://example.com/pricing",
      sections: [
        makeSection({ seq: 1, label: "Hero" }),
        makeSection({ seq: 2, label: "Plans" }),
      ],
    });
    const llm: ClassifyLlmPage = {
      pageRole: "pricing",
      sections: [
        { sectionSeq: 1, sectionRole: "hero", hook: "lab_test_flow" },
        { sectionSeq: 2, sectionRole: "pricing", hook: "monthly_plan" },
      ],
    };

    const result = applyClassification(page, llm, allocator);

    expect(result.page.classifiedBy).toBe("haiku");
    expect(result.page.pageRole).toBe("pricing");
    expect(result.page.sections[0]!.classifiedBy).toBe("haiku");
    expect(result.page.sections[0]!.sectionRole).toBe("hero");
    expect(result.page.sections[0]!.hook).toBe("lab_test_flow");
    expect(result.page.sections[0]!.semanticSlug).toBe(
      "pricing/hero__lab_test_flow",
    );
    expect(result.page.sections[1]!.semanticSlug).toBe(
      "pricing/pricing__monthly_plan",
    );
    expect(result.fallbackSectionCount).toBe(0);
  });
});

describe("applyClassification — partial path", () => {
  it("marks page haiku-partial when LLM misses some sections", () => {
    const allocator = new SemanticSlugAllocator();
    const page = makePage({
      url: "https://example.com/home",
      sections: [
        makeSection({ seq: 1, label: "Hero" }),
        makeSection({ seq: 2, label: "Features", headingText: "Why us" }),
        makeSection({ seq: 3, label: "FAQ" }),
      ],
    });
    // LLM only classifies seq 1 and 3; seq 2 must fall back.
    const llm: ClassifyLlmPage = {
      pageRole: "home",
      sections: [
        { sectionSeq: 1, sectionRole: "hero", hook: "welcome" },
        { sectionSeq: 3, sectionRole: "faq", hook: "questions" },
      ],
    };

    const result = applyClassification(page, llm, allocator);

    expect(result.page.classifiedBy).toBe("haiku-partial");
    expect(result.page.sections[0]!.classifiedBy).toBe("haiku");
    expect(result.page.sections[1]!.classifiedBy).toBe("fallback");
    expect(result.page.sections[1]!.sectionRole).toBe("features");
    expect(result.page.sections[2]!.classifiedBy).toBe("haiku");
    expect(result.fallbackSectionCount).toBe(1);
  });
});

describe("applyClassification — collision handling", () => {
  it("appends -N suffix to collisions within the same page", () => {
    const allocator = new SemanticSlugAllocator();
    const page = makePage({
      url: "https://example.com/home",
      sections: [
        makeSection({ seq: 1, label: "Hero", headingText: "Headline" }),
        makeSection({ seq: 2, label: "Hero", headingText: "Headline" }),
        makeSection({ seq: 3, label: "Hero", headingText: "Headline" }),
      ],
    });

    const result = applyClassification(page, null, allocator);

    expect(result.page.sections[0]!.semanticSlug).toBe("home/hero__headline");
    expect(result.page.sections[1]!.semanticSlug).toBe(
      "home/hero__headline-2",
    );
    expect(result.page.sections[2]!.semanticSlug).toBe(
      "home/hero__headline-3",
    );
    expect(allocator.collisionsResolved).toBe(2);
  });

  it("dedupes slugs across pages sharing the same allocator", () => {
    const allocator = new SemanticSlugAllocator();
    const pageA = makePage({
      seq: 1,
      url: "https://example.com/",
      sections: [makeSection({ seq: 1, label: "Hero", headingText: "Hi" })],
    });
    const pageB = makePage({
      seq: 2,
      url: "https://example.com/duplicate",
      sections: [makeSection({ seq: 1, label: "Hero", headingText: "Hi" })],
    });

    // Page B fakes the same pageRole ("home") via URL that slugs to "home"
    // so the base slug collides. Easiest way: run both pages with a forced
    // pageRole via LLM.
    const llm: ClassifyLlmPage = {
      pageRole: "home",
      sections: [{ sectionSeq: 1, sectionRole: "hero", hook: "hi" }],
    };

    const r1 = applyClassification(pageA, llm, allocator);
    const r2 = applyClassification(pageB, llm, allocator);

    expect(r1.page.sections[0]!.semanticSlug).toBe("home/hero__hi");
    expect(r2.page.sections[0]!.semanticSlug).toBe("home/hero__hi-2");
    expect(allocator.collisionsResolved).toBe(1);
  });
});

describe("applyClassification — indexEntries", () => {
  it("emits one index entry per section with matching semantic slug", () => {
    const allocator = new SemanticSlugAllocator();
    const page = makePage({
      seq: 5,
      url: "https://example.com/product",
      sections: [
        makeSection({
          seq: 1,
          label: "Hero",
          headingText: "Headline",
          screenshotPath: "pages/005-product/sections/001-hero.jpg",
          screenshotAbsolutePath: "/abs/pages/005-product/sections/001-hero.jpg",
          sizeBytes: 12_345,
        }),
      ],
    });

    const result = applyClassification(page, null, allocator);
    expect(result.indexEntries).toHaveLength(1);
    const entry = result.indexEntries[0]!;
    expect(entry.semanticSlug).toBe(result.page.sections[0]!.semanticSlug);
    expect(entry.pageSeq).toBe(5);
    expect(entry.pageRole).toBe("product");
    expect(entry.pageUrl).toBe("https://example.com/product");
    expect(entry.sectionSeq).toBe(1);
    expect(entry.label).toBe("Hero");
    expect(entry.headingText).toBe("Headline");
    expect(entry.screenshotPath).toBe("pages/005-product/sections/001-hero.jpg");
    expect(entry.sizeBytes).toBe(12_345);
    expect(entry.classifiedBy).toBe("fallback");
    // runId is filled in by the caller (the step), not the pure function.
    expect(entry.runId).toBe("");
  });
});

describe("applyClassification — edge cases", () => {
  it("emits a synthetic full-page index entry when no sections are detected", () => {
    const allocator = new SemanticSlugAllocator();
    const page = makePage({ sections: [] });

    const result = applyClassification(page, null, allocator);
    // The page record itself stays section-less — no DOM sections were found.
    expect(result.page.sections).toEqual([]);
    // ...but a synthetic full-page entry is added to the index so the page is
    // still addressable by the section matcher / variation generator.
    expect(result.indexEntries).toHaveLength(1);
    const synthetic = result.indexEntries[0]!;
    expect(synthetic.sectionRole).toBe("content");
    expect(synthetic.classifiedBy).toBe("fallback");
    // Uses the full-page screenshot as its image, with zero bounds.
    expect(synthetic.screenshotPath).toBe(page.fullPageScreenshot);
    expect(synthetic.screenshotAbsolutePath).toBe(
      page.fullPageScreenshotAbsolutePath,
    );
    expect(synthetic.sizeBytes).toBe(page.fullPageSizeBytes);
    expect(synthetic.bounds).toEqual({ x: 0, y: 0, width: 0, height: 0 });
    expect(result.page.classifiedBy).toBe("fallback");
    // The synthetic entry is NOT counted as a fallback section — it never
    // lands in page.sections, so the per-section fallback tally stays 0.
    expect(result.fallbackSectionCount).toBe(0);
  });

  it("treats zero-section page with llmPage as 'haiku' (vacuously)", () => {
    const allocator = new SemanticSlugAllocator();
    const page = makePage({ sections: [] });
    const llm: ClassifyLlmPage = { pageRole: "home", sections: [] };

    const result = applyClassification(page, llm, allocator);
    expect(result.page.classifiedBy).toBe("haiku");
  });

  it("falls back when LLM section references a non-existent seq", () => {
    // If LLM hallucinates a seq that doesn't exist, it's silently
    // ignored — real sections get fallback treatment.
    const allocator = new SemanticSlugAllocator();
    const page = makePage({
      sections: [makeSection({ seq: 1, label: "Hero" })],
    });
    const llm: ClassifyLlmPage = {
      pageRole: "home",
      sections: [
        { sectionSeq: 99, sectionRole: "hero", hook: "ghost" },
      ],
    };

    const result = applyClassification(page, llm, allocator);
    expect(result.page.sections[0]!.classifiedBy).toBe("fallback");
    expect(result.page.classifiedBy).toBe("haiku-partial");
  });
});
