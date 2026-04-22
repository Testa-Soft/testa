import { beforeEach, describe, expect, it, vi } from "vitest";
import { createClassifySectionsStep } from "../../../../src/workflows/funnel-crawl/steps/classify-sections-step.js";
import { createAgentContext } from "../../../../src/core/agent-context.js";
import {
  _resetWarnedKeysForTests,
} from "../../../../src/workflows/funnel-crawl/llm/run-scout.js";
import type {
  CrawlStepOutput,
  RawPageRecord,
  RawSectionRecord,
} from "../../../../src/workflows/funnel-crawl/schemas.js";
import {
  makeFakeAnthropic,
  toolUseBlock,
} from "../classification/fake-anthropic.js";
import { CLASSIFY_PAGE_TOOL_NAME } from "../../../../src/workflows/funnel-crawl/classification/classify-page.js";

beforeEach(() => {
  _resetWarnedKeysForTests();
  vi.spyOn(console, "warn").mockImplementation(() => {}).mockClear();
});

function makeSection(overrides: Partial<RawSectionRecord> = {}): RawSectionRecord {
  return {
    seq: 1,
    slug: "hero",
    label: "hero",
    tag: "section",
    headingText: "Welcome",
    bounds: { x: 0, y: 0, width: 1280, height: 500 },
    elementCount: 10,
    screenshotPath: "pages/001-home/sections/001-hero.jpg",
    screenshotAbsolutePath: "/abs/pages/001-home/sections/001-hero.jpg",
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
    fullPageScreenshotAbsolutePath: "/abs/pages/001-home/full.jpg",
    fullPageSizeBytes: 100_000,
    sections: [],
    actions: [],
    capturedAt: new Date().toISOString(),
    ...overrides,
  };
}

function makeCrawlOutput(
  pages: readonly RawPageRecord[],
  runId = "test-run",
): CrawlStepOutput {
  return {
    runId,
    startUrl: "https://example.com/",
    pages: [...pages],
    cacheStats: { cacheHits: 0, cacheMisses: pages.length, cacheSize: 0 },
    durationMs: 1000,
  };
}

function contextWithCrawlOutput(output: CrawlStepOutput) {
  return createAgentContext({
    runId: output.runId,
    workflowName: "funnel-crawl",
  }).withStepResult("dedupe-screenshots", {
    stepId: "dedupe-screenshots",
    status: "completed",
    output,
    startedAt: new Date(),
  });
}

describe("createClassifySectionsStep", () => {
  it("throws StepError when dedupe-screenshots output is missing", async () => {
    const { client } = makeFakeAnthropic(() =>
      toolUseBlock(CLASSIFY_PAGE_TOOL_NAME, {
        pageRole: "home",
        sections: [],
      }),
    );
    const step = createClassifySectionsStep({ client });
    const ctx = createAgentContext({
      runId: "test",
      workflowName: "funnel-crawl",
    });
    await expect(step.execute({}, ctx)).rejects.toThrow(
      /dedupe-screenshots step produced no output/,
    );
  });

  it("classifies every page via Haiku on the happy path", async () => {
    const page1 = makePage({
      seq: 1,
      url: "https://example.com/",
      sections: [
        makeSection({ seq: 1, label: "hero" }),
        makeSection({ seq: 2, label: "features", headingText: "Benefits" }),
      ],
    });
    const page2 = makePage({
      seq: 2,
      url: "https://example.com/pricing",
      sections: [makeSection({ seq: 1, label: "pricing" })],
    });

    // Return a different LLM response per page (scripted by call order).
    const responses = [
      toolUseBlock(CLASSIFY_PAGE_TOOL_NAME, {
        pageRole: "home",
        sections: [
          { sectionSeq: 1, sectionRole: "hero", hook: "welcome" },
          { sectionSeq: 2, sectionRole: "features", hook: "benefits" },
        ],
      }),
      toolUseBlock(CLASSIFY_PAGE_TOOL_NAME, {
        pageRole: "pricing",
        sections: [
          { sectionSeq: 1, sectionRole: "pricing", hook: "monthly_plan" },
        ],
      }),
    ];
    let i = 0;
    const { client, create } = makeFakeAnthropic(() => {
      const r = responses[i++]!;
      return r;
    });

    const step = createClassifySectionsStep({ client, concurrency: 1 });
    const ctx = contextWithCrawlOutput(makeCrawlOutput([page1, page2]));
    const result = await step.execute({}, ctx);

    expect(create).toHaveBeenCalledTimes(2);
    expect(result.pages).toHaveLength(2);
    expect(result.pages[0]!.classifiedBy).toBe("haiku");
    expect(result.pages[0]!.pageRole).toBe("home");
    expect(result.pages[0]!.sections[0]!.semanticSlug).toBe(
      "home/hero__welcome",
    );
    expect(result.pages[1]!.classifiedBy).toBe("haiku");
    expect(result.pages[1]!.pageRole).toBe("pricing");
    expect(result.pages[1]!.sections[0]!.semanticSlug).toBe(
      "pricing/pricing__monthly_plan",
    );
    expect(result.classificationStats).toEqual({
      haikuOk: 2,
      haikuPartial: 0,
      fallback: 0,
      collisionsResolved: 0,
    });
  });

  it("falls back deterministically when the LLM call errors", async () => {
    const page = makePage({
      url: "https://example.com/pricing",
      sections: [
        makeSection({ seq: 1, label: "Hero", headingText: "Welcome" }),
      ],
    });
    // Client throws every call → classifyPage resolves to the empty
    // sentinel → step runs full fallback path.
    const { client } = makeFakeAnthropic(() => {
      const err = new Error("synthetic api failure") as Error & {
        status?: number;
      };
      err.status = 500;
      throw err;
    });

    const step = createClassifySectionsStep({ client });
    const ctx = contextWithCrawlOutput(makeCrawlOutput([page]));
    const result = await step.execute({}, ctx);

    expect(result.pages).toHaveLength(1);
    expect(result.pages[0]!.classifiedBy).toBe("fallback");
    expect(result.pages[0]!.pageRole).toBe("pricing");
    expect(result.pages[0]!.sections[0]!.sectionRole).toBe("hero");
    expect(result.pages[0]!.sections[0]!.classifiedBy).toBe("fallback");
    expect(result.classificationStats).toEqual({
      haikuOk: 0,
      haikuPartial: 0,
      fallback: 1,
      collisionsResolved: 0,
    });
  });

  it("marks pages haiku-partial when LLM misses some sections", async () => {
    const page = makePage({
      url: "https://example.com/",
      sections: [
        makeSection({ seq: 1, label: "Hero" }),
        makeSection({ seq: 2, label: "Features", headingText: "Why us" }),
      ],
    });
    const { client } = makeFakeAnthropic(() =>
      toolUseBlock(CLASSIFY_PAGE_TOOL_NAME, {
        pageRole: "home",
        sections: [{ sectionSeq: 1, sectionRole: "hero", hook: "welcome" }],
      }),
    );

    const step = createClassifySectionsStep({ client });
    const ctx = contextWithCrawlOutput(makeCrawlOutput([page]));
    const result = await step.execute({}, ctx);

    expect(result.pages[0]!.classifiedBy).toBe("haiku-partial");
    expect(result.classificationStats).toEqual({
      haikuOk: 0,
      haikuPartial: 1,
      fallback: 0,
      collisionsResolved: 0,
    });
  });

  it("populates sectionIndex keyed by semanticSlug with the run id", async () => {
    const page = makePage({
      url: "https://example.com/pricing",
      sections: [makeSection({ seq: 1, label: "hero" })],
    });
    const { client } = makeFakeAnthropic(() =>
      toolUseBlock(CLASSIFY_PAGE_TOOL_NAME, {
        pageRole: "pricing",
        sections: [
          { sectionSeq: 1, sectionRole: "hero", hook: "welcome" },
        ],
      }),
    );

    const step = createClassifySectionsStep({ client });
    const ctx = contextWithCrawlOutput(
      makeCrawlOutput([page], "my-run-id"),
    );
    const result = await step.execute({}, ctx);

    expect(Object.keys(result.sectionIndex)).toEqual([
      "pricing/hero__welcome",
    ]);
    const entry = result.sectionIndex["pricing/hero__welcome"]!;
    expect(entry.runId).toBe("my-run-id");
    expect(entry.pageRole).toBe("pricing");
    expect(entry.sectionRole).toBe("hero");
    expect(entry.hook).toBe("welcome");
    expect(entry.classifiedBy).toBe("haiku");
  });

  it("resolves slug collisions across pages via the shared allocator", async () => {
    const page1 = makePage({
      seq: 1,
      url: "https://example.com/",
      sections: [makeSection({ seq: 1, label: "hero" })],
    });
    const page2 = makePage({
      seq: 2,
      url: "https://example.com/other",
      sections: [makeSection({ seq: 1, label: "hero" })],
    });
    // Force both pages to produce the SAME base slug.
    const { client } = makeFakeAnthropic(() =>
      toolUseBlock(CLASSIFY_PAGE_TOOL_NAME, {
        pageRole: "home",
        sections: [{ sectionSeq: 1, sectionRole: "hero", hook: "welcome" }],
      }),
    );

    const step = createClassifySectionsStep({ client, concurrency: 1 });
    const ctx = contextWithCrawlOutput(makeCrawlOutput([page1, page2]));
    const result = await step.execute({}, ctx);

    expect(result.pages[0]!.sections[0]!.semanticSlug).toBe(
      "home/hero__welcome",
    );
    expect(result.pages[1]!.sections[0]!.semanticSlug).toBe(
      "home/hero__welcome-2",
    );
    expect(result.classificationStats.collisionsResolved).toBe(1);
  });

  it("preserves runId, startUrl, and cacheStats from the crawl output", async () => {
    const page = makePage({
      sections: [makeSection({ seq: 1, label: "hero" })],
    });
    const { client } = makeFakeAnthropic(() =>
      toolUseBlock(CLASSIFY_PAGE_TOOL_NAME, {
        pageRole: "home",
        sections: [{ sectionSeq: 1, sectionRole: "hero", hook: "welcome" }],
      }),
    );

    const step = createClassifySectionsStep({ client });
    const crawl: CrawlStepOutput = {
      runId: "preserve-me",
      startUrl: "https://start.example.com/",
      pages: [page],
      cacheStats: { cacheHits: 5, cacheMisses: 10, cacheSize: 3 },
      durationMs: 12_345,
    };
    const result = await step.execute({}, contextWithCrawlOutput(crawl));

    expect(result.runId).toBe("preserve-me");
    expect(result.startUrl).toBe("https://start.example.com/");
    expect(result.cacheStats).toEqual({
      cacheHits: 5,
      cacheMisses: 10,
      cacheSize: 3,
    });
    // durationMs accumulates crawl time + classify time, so it must be
    // at least the original crawl duration.
    expect(result.durationMs).toBeGreaterThanOrEqual(12_345);
  });

  it("handles empty pages list", async () => {
    const { client, create } = makeFakeAnthropic(() =>
      toolUseBlock(CLASSIFY_PAGE_TOOL_NAME, {
        pageRole: "home",
        sections: [],
      }),
    );
    const step = createClassifySectionsStep({ client });
    const ctx = contextWithCrawlOutput(makeCrawlOutput([]));
    const result = await step.execute({}, ctx);
    expect(result.pages).toEqual([]);
    expect(result.sectionIndex).toEqual({});
    expect(create).not.toHaveBeenCalled();
  });
});
