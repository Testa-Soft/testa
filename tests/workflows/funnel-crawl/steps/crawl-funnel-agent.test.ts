/**
 * Integration test for the heuristic-crawl-powered crawl-funnel step.
 *
 * Strategy: mock `playwright`, `ScreenshotStore`, and `runHeuristicCrawl`.
 * The mock crawl loop adds pages directly to the session that the step
 * passes in. This tests the full wiring: step → browser setup → crawl
 * loop → session → output, without requiring a real browser or API key.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createAgentContext } from "../../../../src/core/agent-context.js";
import type { ClaudeClient } from "../../../../src/ai/claude-client.js";
import type { RawPageRecord } from "../../../../src/workflows/funnel-crawl/schemas.js";

// ─── Hoisted mocks ───

const { mockPage, mockBrowser, mockBrowserContext } = vi.hoisted(() => {
  const mockPage = {
    url: vi.fn().mockReturnValue("https://example.com"),
    title: vi.fn().mockResolvedValue("Example Site"),
    goto: vi.fn().mockResolvedValue(undefined),
    screenshot: vi.fn().mockResolvedValue(Buffer.from("fake-jpeg")),
    evaluate: vi.fn().mockResolvedValue("fake-hash"),
    close: vi.fn().mockResolvedValue(undefined),
    addInitScript: vi.fn().mockResolvedValue(undefined),
  };

  const mockBrowserContext = {
    newPage: vi.fn().mockResolvedValue(mockPage),
    close: vi.fn().mockResolvedValue(undefined),
  };

  const mockBrowser = {
    newContext: vi.fn().mockResolvedValue(mockBrowserContext),
    close: vi.fn().mockResolvedValue(undefined),
  };

  return { mockPage, mockBrowser, mockBrowserContext };
});

vi.mock("playwright", () => ({
  chromium: {
    launch: vi.fn().mockResolvedValue(mockBrowser),
  },
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    promises: {
      ...actual.promises,
      mkdir: vi.fn().mockResolvedValue(undefined),
      writeFile: vi.fn().mockResolvedValue(undefined),
    },
  };
});

vi.mock(
  "../../../../src/workflows/funnel-crawl/storage/screenshot-store.js",
  () => {
    const fakeRef = {
      absolutePath: "/tmp/test/fake.jpg",
      relativePath: "pages/001-home/full.jpg",
      apiPath: "/screenshots/test-run/pages/001-home/full.jpg",
      sizeBytes: 9,
    };
    class MockScreenshotStore {
      runId: string;
      runRoot: string;
      constructor(runId: string) {
        this.runId = runId;
        this.runRoot = "/tmp/test";
      }
      async init() {}
      async writeFullPage() { return fakeRef; }
      async writeSection() { return fakeRef; }
      async writeManifest() { return fakeRef; }
    }
    return {
      ScreenshotStore: MockScreenshotStore,
      SCREENSHOT_ROOT: "/tmp/test-screenshots",
      SCREENSHOT_URL_PREFIX: "/screenshots",
      resolveRunId: vi.fn().mockImplementation(
        async (opts: { name?: string; runId?: string; fallbackId: string }) =>
          opts.runId ?? opts.fallbackId,
      ),
    };
  },
);

// Mock the heuristic crawl loop — the step delegates all crawl logic to it
vi.mock(
  "../../../../src/workflows/funnel-crawl/crawler/heuristic-crawl-loop.js",
  () => ({
    runHeuristicCrawl: vi.fn().mockResolvedValue(undefined),
  }),
);

// Now import the step and the mocked module (after mocks)
import { createCrawlFunnelStep } from "../../../../src/workflows/funnel-crawl/steps/crawl-funnel-step.js";
import { runHeuristicCrawl } from "../../../../src/workflows/funnel-crawl/crawler/heuristic-crawl-loop.js";

const mockRunHeuristicCrawl = vi.mocked(runHeuristicCrawl);

function makeContext(runId = "test-run") {
  return createAgentContext({
    runId,
    workflowName: "funnel-crawl",
  });
}

function makeFakeClaude(): ClaudeClient {
  return {
    complete: vi.fn(),
    completeStructured: vi.fn(),
  } as unknown as ClaudeClient;
}

function makePageRecord(overrides: Partial<RawPageRecord> = {}): RawPageRecord {
  return {
    seq: 1,
    url: "https://example.com",
    title: "Example Site",
    pageType: "landing",
    pathString: "/",
    depth: 0,
    isTerminal: false,
    reasoning: "Heuristic: CTA buttons",
    fullPageScreenshot: "pages/001-example/full.jpg",
    fullPageScreenshotAbsolutePath: "/tmp/test/pages/001-example/full.jpg",
    fullPageSizeBytes: 100,
    sections: [],
    actions: [],
    capturedAt: new Date().toISOString(),
    ...overrides,
  };
}

describe("createCrawlFunnelStep (heuristic hybrid)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Default: runHeuristicCrawl does nothing (no pages captured)
    mockRunHeuristicCrawl.mockResolvedValue(undefined);
  });

  it("throws StepError when no ClaudeClient is provided", async () => {
    const step = createCrawlFunnelStep();
    const ctx = makeContext();

    await expect(
      step.execute({ startUrl: "https://example.com" }, ctx),
    ).rejects.toThrow(/requires a ClaudeClient/);
  });

  it("captures pages via heuristic crawl and returns CrawlStepOutput", async () => {
    // Mock crawl loop to add pages to the session
    mockRunHeuristicCrawl.mockImplementation(async (_startUrl, opts) => {
      opts.session.addPage(makePageRecord({
        seq: 1,
        url: "https://example.com",
        pageType: "landing",
        reasoning: "Heuristic: CTA buttons",
      }));
      opts.session.addPage(makePageRecord({
        seq: 2,
        url: "https://example.com/quiz",
        pageType: "quiz",
        reasoning: "Heuristic: progress indicator, 4 option buttons",
      }));
    });

    const step = createCrawlFunnelStep({ claude: makeFakeClaude() });
    const ctx = makeContext("test-run-123");
    const result = await step.execute(
      { startUrl: "https://example.com" },
      ctx,
    );

    expect(result.runId).toBe("test-run-123");
    expect(result.startUrl).toBe("https://example.com");
    expect(result.pages).toHaveLength(2);
    expect(result.durationMs).toBeGreaterThanOrEqual(0);

    expect(result.pages[0]!.seq).toBe(1);
    expect(result.pages[0]!.pageType).toBe("landing");

    expect(result.pages[1]!.seq).toBe(2);
    expect(result.pages[1]!.pageType).toBe("quiz");
  });

  it("closes browser even when the crawl loop throws", async () => {
    mockRunHeuristicCrawl.mockRejectedValue(new Error("Snapshot extraction crashed"));

    const step = createCrawlFunnelStep({ claude: makeFakeClaude() });

    await expect(
      step.execute({ startUrl: "https://example.com" }, makeContext()),
    ).rejects.toThrow(/Crawl failed/);

    expect(mockBrowser.close).toHaveBeenCalledOnce();
  });

  it("passes correct options to runHeuristicCrawl", async () => {
    const claude = makeFakeClaude();
    const step = createCrawlFunnelStep({ claude });
    await step.execute(
      {
        startUrl: "https://example.com",
        waitAfterClick: 2000,
        maxIterations: 80,
        maxDurationMs: 300_000,
        enoughPages: 12,
      },
      makeContext(),
    );

    expect(mockRunHeuristicCrawl).toHaveBeenCalledOnce();
    const [startUrl, opts] = mockRunHeuristicCrawl.mock.calls[0]!;
    expect(startUrl).toBe("https://example.com");
    expect(opts.page).toBeDefined();
    expect(opts.store).toBeDefined();
    expect(opts.session).toBeDefined();
    expect(opts.logger).toBeDefined();
    expect(opts.claude).toBe(claude);
    expect(opts.config.waitAfterClick).toBe(2000);
    expect(opts.config.viewportWidth).toBe(1440);
    expect(opts.config.viewportHeight).toBe(1080);
    expect(opts.maxIterations).toBe(80);
    expect(opts.maxDurationMs).toBe(300_000);
    expect(opts.enoughPages).toBe(12);
  });

  it("uses input.runId over context.runId when provided", async () => {
    const step = createCrawlFunnelStep({ claude: makeFakeClaude() });
    const result = await step.execute(
      { startUrl: "https://example.com", runId: "custom-run-id" },
      makeContext("context-run-id"),
    );

    expect(result.runId).toBe("custom-run-id");
  });

  it("returns empty pages when no screenshots are taken", async () => {
    const step = createCrawlFunnelStep({ claude: makeFakeClaude() });
    const result = await step.execute(
      { startUrl: "https://example.com" },
      makeContext(),
    );

    expect(result.pages).toEqual([]);
  });

  it("output validates against CrawlStepOutputSchema", async () => {
    const { CrawlStepOutputSchema } = await import(
      "../../../../src/workflows/funnel-crawl/schemas.js"
    );

    mockRunHeuristicCrawl.mockImplementation(async (_startUrl, opts) => {
      opts.session.addPage(makePageRecord());
    });

    const step = createCrawlFunnelStep({ claude: makeFakeClaude() });
    const result = await step.execute(
      { startUrl: "https://example.com" },
      makeContext(),
    );

    const parsed = CrawlStepOutputSchema.safeParse(result);
    expect(parsed.success).toBe(true);
  });

  it("applies __name polyfill via addInitScript", async () => {
    const step = createCrawlFunnelStep({ claude: makeFakeClaude() });
    await step.execute(
      { startUrl: "https://example.com" },
      makeContext(),
    );

    expect(mockPage.addInitScript).toHaveBeenCalledOnce();
    const script = mockPage.addInitScript.mock.calls[0]![0] as string;
    expect(script).toContain("__name");
    expect(script).toContain("__defProp");
  });

  it("sets up browser with correct viewport", async () => {
    const step = createCrawlFunnelStep({ claude: makeFakeClaude() });
    await step.execute(
      { startUrl: "https://example.com", viewportWidth: 1280, viewportHeight: 800 },
      makeContext(),
    );

    expect(mockBrowser.newContext).toHaveBeenCalledWith({
      viewport: { width: 1280, height: 800 },
      ignoreHTTPSErrors: true,
    });
  });

  it("launches and closes browser on successful crawl", async () => {
    const step = createCrawlFunnelStep({ claude: makeFakeClaude() });
    await step.execute(
      { startUrl: "https://example.com" },
      makeContext(),
    );

    const { chromium } = await import("playwright");
    expect(chromium.launch).toHaveBeenCalledOnce();
    expect(mockBrowser.close).toHaveBeenCalledOnce();
  });
});
