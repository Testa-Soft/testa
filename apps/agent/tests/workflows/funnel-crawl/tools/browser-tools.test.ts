import { describe, expect, it, vi, beforeEach } from "vitest";
import type { Page } from "playwright";
import type { PageSnapshot } from "../../../../src/workflows/funnel-crawl/types.js";
import type { BrowserToolContext } from "../../../../src/workflows/funnel-crawl/tools/index.js";
import type { ScreenshotStore } from "../../../../src/workflows/funnel-crawl/storage/screenshot-store.js";
import { CrawlSession } from "../../../../src/workflows/funnel-crawl/crawler/crawl-session.js";

// ─── Mock browser primitives ───

vi.mock(
  "../../../../src/workflows/funnel-crawl/browser/page-utils.js",
  () => ({
    extractPageSnapshot: vi.fn(),
    hashPageContent: vi.fn(),
    dismissPopups: vi.fn(),
    snapshotDiff: vi.fn(),
    prepareForScreenshot: vi.fn(),
    waitForSettle: vi.fn(),
  }),
);

vi.mock(
  "../../../../src/workflows/funnel-crawl/browser/sections.js",
  () => ({
    detectSections: vi.fn().mockResolvedValue([]),
  }),
);

vi.mock(
  "../../../../src/workflows/funnel-crawl/browser/capture-sections.js",
  () => ({
    captureSectionScreenshots: vi.fn().mockResolvedValue({ results: [], droppedCount: 0 }),
  }),
);

vi.mock(
  "../../../../src/workflows/funnel-crawl/crawler/actions.js",
  () => ({
    executeAdvanceAction: vi.fn(),
    executeFillAction: vi.fn(),
    preparePageForCrawling: vi.fn(),
  }),
);

import {
  extractPageSnapshot,
  hashPageContent,
  dismissPopups,
  snapshotDiff,
  prepareForScreenshot,
} from "../../../../src/workflows/funnel-crawl/browser/page-utils.js";

import {
  executeAdvanceAction,
  executeFillAction,
  preparePageForCrawling,
} from "../../../../src/workflows/funnel-crawl/crawler/actions.js";

import { createBrowserTools } from "../../../../src/workflows/funnel-crawl/tools/index.js";
import { createGetPageSnapshotTool } from "../../../../src/workflows/funnel-crawl/tools/get-page-snapshot.js";
import { createClickElementTool } from "../../../../src/workflows/funnel-crawl/tools/click-element.js";
import { createFillInputTool } from "../../../../src/workflows/funnel-crawl/tools/fill-input.js";
import { createNavigateToTool } from "../../../../src/workflows/funnel-crawl/tools/navigate-to.js";
import { createCheckPageStateTool } from "../../../../src/workflows/funnel-crawl/tools/check-page-state.js";
import { createRunScriptTool } from "../../../../src/workflows/funnel-crawl/tools/run-script.js";
import { createReportFindingsTool } from "../../../../src/workflows/funnel-crawl/tools/report-findings.js";
import { createTakeScreenshotTool } from "../../../../src/workflows/funnel-crawl/tools/take-screenshot.js";
import { createDismissPopupsTool } from "../../../../src/workflows/funnel-crawl/tools/dismiss-popups.js";

// ─── Helpers ───

function mockPage(overrides: Partial<Page> = {}): Page {
  return {
    url: vi.fn().mockReturnValue("https://example.com"),
    title: vi.fn().mockResolvedValue("Example"),
    goto: vi.fn().mockResolvedValue(null),
    screenshot: vi.fn().mockResolvedValue(Buffer.from("fake-jpeg")),
    evaluate: vi.fn().mockResolvedValue(null),
    waitForSelector: vi.fn().mockResolvedValue(null),
    ...overrides,
  } as unknown as Page;
}

function mockLogger() {
  return {
    info: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
  };
}

function mockStore(): ScreenshotStore {
  const fakeRef = {
    absolutePath: "/tmp/test/fake.jpg",
    relativePath: "pages/001-home/full.jpg",
    apiPath: "/screenshots/test-run/pages/001-home/full.jpg",
    sizeBytes: 9,
  };
  return {
    runId: "test-run",
    runRoot: "/tmp/test",
    init: vi.fn().mockResolvedValue(undefined),
    writeFullPage: vi.fn().mockResolvedValue(fakeRef),
    writeSection: vi.fn().mockResolvedValue({
      ...fakeRef,
      relativePath: "pages/001-home/sections/001-hero.jpg",
      apiPath: "/screenshots/test-run/pages/001-home/sections/001-hero.jpg",
    }),
    writeManifest: vi.fn().mockResolvedValue(fakeRef),
  } as unknown as ScreenshotStore;
}

function makeBrowserToolContext(
  pageOverrides: Partial<Page> = {},
): BrowserToolContext {
  return {
    page: mockPage(pageOverrides),
    store: mockStore(),
    session: new CrawlSession(),
    logger: mockLogger(),
    config: {
      waitAfterClick: 1000,
      viewportWidth: 1440,
      viewportHeight: 1080,
    },
  };
}

const MOCK_SNAPSHOT: PageSnapshot = {
  title: "Example",
  headings: ["Welcome"],
  bodyText: "Hello world",
  elements: [
    {
      tag: "button",
      type: "button",
      text: "Click me",
      href: null,
      name: null,
      placeholder: null,
      required: false,
      selector: "button#cta",
      aboveFold: true,
    },
  ],
  forms: [],
  links: [
    {
      href: "https://example.com/about",
      text: "About",
      selector: 'a[href="/about"]',
      aboveFold: true,
    },
  ],
};

// ─── Tests ───

describe("createBrowserTools", () => {
  it("returns a ToolRegistry with 10 tools registered", () => {
    const ctx = makeBrowserToolContext();
    const registry = createBrowserTools(ctx);
    expect(registry.size).toBe(10);
  });

  it("registers all expected tool names", () => {
    const ctx = makeBrowserToolContext();
    const registry = createBrowserTools(ctx);
    const names = registry.list();
    expect(names).toContain("get_page_snapshot");
    expect(names).toContain("take_screenshot");
    expect(names).toContain("click_element");
    expect(names).toContain("fill_input");
    expect(names).toContain("navigate_to");
    expect(names).toContain("check_page_state");
    expect(names).toContain("dismiss_popups");
    expect(names).toContain("run_script");
    expect(names).toContain("report_findings");
    expect(names).toContain("drop_page");
  });
});

describe("get_page_snapshot", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns snapshot with url, title, elements[], and links[]", async () => {
    vi.mocked(extractPageSnapshot).mockResolvedValue(MOCK_SNAPSHOT);
    const ctx = makeBrowserToolContext();
    const tool = createGetPageSnapshotTool(ctx);

    const result = (await tool.execute({})) as Record<string, unknown>;

    expect(result["url"]).toBe("https://example.com");
    expect(result["title"]).toBe("Example");
    expect(result["elements"]).toEqual(MOCK_SNAPSHOT.elements);
    expect(result["links"]).toEqual(MOCK_SNAPSHOT.links);
    expect(extractPageSnapshot).toHaveBeenCalledWith(ctx.page);
  });
});

describe("click_element", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns success with change info when click succeeds", async () => {
    vi.mocked(extractPageSnapshot)
      .mockResolvedValueOnce(MOCK_SNAPSHOT)
      .mockResolvedValueOnce({
        ...MOCK_SNAPSHOT,
        headings: ["New Page"],
      });
    vi.mocked(executeAdvanceAction).mockResolvedValue(true);
    vi.mocked(snapshotDiff).mockReturnValue({
      structureChanged: true,
      summary: "headings changed",
    });

    const ctx = makeBrowserToolContext();
    const tool = createClickElementTool(ctx);

    const result = (await tool.execute({
      selector: "button#cta",
      label: "Click me",
    })) as Record<string, unknown>;

    expect(result["success"]).toBe(true);
    expect(result["urlChanged"]).toBe(false);
    expect(result["pageChanged"]).toBe(true);
    expect(result["changeSummary"]).toBe("headings changed");
    expect(executeAdvanceAction).toHaveBeenCalledOnce();
  });

  it("detects URL change after click", async () => {
    const page = mockPage();
    vi.mocked(page.url)
      .mockReturnValueOnce("https://example.com")    // urlBefore
      .mockReturnValueOnce("https://example.com/next") // urlAfter
      .mockReturnValue("https://example.com/next");    // any further calls

    vi.mocked(extractPageSnapshot).mockResolvedValue(MOCK_SNAPSHOT);
    vi.mocked(executeAdvanceAction).mockResolvedValue(true);
    vi.mocked(snapshotDiff).mockReturnValue({
      structureChanged: false,
      summary: "same page structure",
    });

    const ctx: BrowserToolContext = {
      page,
      store: mockStore(),
      session: new CrawlSession(),
      logger: mockLogger(),
      config: { waitAfterClick: 1000, viewportWidth: 1440, viewportHeight: 1080 },
    };
    const tool = createClickElementTool(ctx);

    const result = (await tool.execute({
      selector: "a#link",
      label: "Next",
    })) as Record<string, unknown>;

    expect(result["urlChanged"]).toBe(true);
    expect(result["urlBefore"]).toBe("https://example.com");
    expect(result["urlAfter"]).toBe("https://example.com/next");
  });
});

describe("fill_input", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns success when fill succeeds", async () => {
    vi.mocked(executeFillAction).mockResolvedValue(true);
    const ctx = makeBrowserToolContext();
    const tool = createFillInputTool(ctx);

    const result = (await tool.execute({
      selector: "input#email",
      label: "Email",
      fillType: "email",
      value: "test@example.com",
    })) as Record<string, unknown>;

    expect(result["success"]).toBe(true);
    expect(executeFillAction).toHaveBeenCalledOnce();
  });

  it("returns failure when fill fails", async () => {
    vi.mocked(executeFillAction).mockResolvedValue(false);
    const ctx = makeBrowserToolContext();
    const tool = createFillInputTool(ctx);

    const result = (await tool.execute({
      selector: "input#email",
      label: "Email",
      fillType: "text",
      value: "hello",
    })) as Record<string, unknown>;

    expect(result["success"]).toBe(false);
  });
});

describe("navigate_to", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns success with final URL and title", async () => {
    vi.mocked(preparePageForCrawling).mockResolvedValue(undefined);
    vi.mocked(dismissPopups).mockResolvedValue(undefined);

    const page = mockPage();
    vi.mocked(page.url).mockReturnValue("https://example.com/pricing");
    vi.mocked(page.title).mockResolvedValue("Pricing");

    const ctx: BrowserToolContext = {
      page,
      store: mockStore(),
      session: new CrawlSession(),
      logger: mockLogger(),
      config: { waitAfterClick: 1000, viewportWidth: 1440, viewportHeight: 1080 },
    };
    const tool = createNavigateToTool(ctx);

    const result = (await tool.execute({
      url: "https://example.com/pricing",
    })) as Record<string, unknown>;

    expect(result["success"]).toBe(true);
    expect(result["finalUrl"]).toBe("https://example.com/pricing");
    expect(result["title"]).toBe("Pricing");
    expect(page.goto).toHaveBeenCalledWith("https://example.com/pricing", {
      waitUntil: "domcontentloaded",
      timeout: 30_000,
    });
    expect(preparePageForCrawling).toHaveBeenCalledWith(page);
    expect(dismissPopups).toHaveBeenCalledWith(page);
  });

  it("returns failure when navigation throws", async () => {
    const page = mockPage();
    vi.mocked(page.goto).mockRejectedValue(new Error("net::ERR_CONNECTION_REFUSED"));
    vi.mocked(page.url).mockReturnValue("about:blank");
    vi.mocked(page.title).mockResolvedValue("");

    const ctx: BrowserToolContext = {
      page,
      store: mockStore(),
      session: new CrawlSession(),
      logger: mockLogger(),
      config: { waitAfterClick: 1000, viewportWidth: 1440, viewportHeight: 1080 },
    };
    const tool = createNavigateToTool(ctx);

    const result = (await tool.execute({
      url: "https://unreachable.example.com",
    })) as Record<string, unknown>;

    expect(result["success"]).toBe(false);
  });
});

describe("check_page_state", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns changed: true on first call (no previous hash)", async () => {
    vi.mocked(hashPageContent).mockResolvedValue("abc123");
    const ctx = makeBrowserToolContext();
    const tool = createCheckPageStateTool(ctx);

    const result = (await tool.execute({})) as Record<string, unknown>;

    expect(result["changed"]).toBe(true);
    expect(result["contentHash"]).toBe("abc123");
    expect(result["currentUrl"]).toBe("https://example.com");
  });

  it("returns changed: false when hash is the same", async () => {
    vi.mocked(hashPageContent).mockResolvedValue("abc123");
    const ctx = makeBrowserToolContext();
    const tool = createCheckPageStateTool(ctx);

    // First call: changed = true (no previous)
    await tool.execute({});
    // Second call: same hash, changed = false
    const result = (await tool.execute({})) as Record<string, unknown>;

    expect(result["changed"]).toBe(false);
  });

  it("returns changed: true when hash changes", async () => {
    vi.mocked(hashPageContent)
      .mockResolvedValueOnce("abc123")
      .mockResolvedValueOnce("def456");

    const ctx = makeBrowserToolContext();
    const tool = createCheckPageStateTool(ctx);

    await tool.execute({});
    const result = (await tool.execute({})) as Record<string, unknown>;

    expect(result["changed"]).toBe(true);
    expect(result["contentHash"]).toBe("def456");
  });
});

describe("run_script", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns stringified result on success", async () => {
    const page = mockPage();
    vi.mocked(page.evaluate).mockResolvedValue(42);

    const ctx: BrowserToolContext = {
      page,
      store: mockStore(),
      session: new CrawlSession(),
      logger: mockLogger(),
      config: { waitAfterClick: 1000, viewportWidth: 1440, viewportHeight: 1080 },
    };
    const tool = createRunScriptTool(ctx);

    const result = (await tool.execute({
      code: "1 + 1",
    })) as Record<string, unknown>;

    expect(result["result"]).toBe("42");
  });

  it("returns error message on evaluate failure", async () => {
    const page = mockPage();
    vi.mocked(page.evaluate).mockRejectedValue(new Error("Script error"));

    const ctx: BrowserToolContext = {
      page,
      store: mockStore(),
      session: new CrawlSession(),
      logger: mockLogger(),
      config: { waitAfterClick: 1000, viewportWidth: 1440, viewportHeight: 1080 },
    };
    const tool = createRunScriptTool(ctx);

    const result = (await tool.execute({
      code: "throw new Error('fail')",
    })) as Record<string, unknown>;

    expect(result["result"]).toBeNull();
    expect(result["error"]).toBe("Script error");
  });
});

describe("report_findings", () => {
  it("returns acknowledged: true", async () => {
    const ctx = makeBrowserToolContext();
    const tool = createReportFindingsTool(ctx);

    const result = (await tool.execute({
      summary: "Found 3 pages in the signup funnel",
    })) as Record<string, unknown>;

    expect(result["acknowledged"]).toBe(true);
  });
});

describe("dismiss_popups tool", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("calls dismissPopups and returns dismissed: true", async () => {
    vi.mocked(dismissPopups).mockResolvedValue(undefined);
    const ctx = makeBrowserToolContext();
    const tool = createDismissPopupsTool(ctx);

    const result = (await tool.execute({})) as Record<string, unknown>;

    expect(result["dismissed"]).toBe(true);
    expect(dismissPopups).toHaveBeenCalledWith(ctx.page);
  });
});

describe("take_screenshot tool", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("exists in the registry with expected name", () => {
    const ctx = makeBrowserToolContext();
    const registry = createBrowserTools(ctx);
    expect(registry.has("take_screenshot")).toBe(true);
  });

  it("has correct input schema accepting optional label", () => {
    const ctx = makeBrowserToolContext();
    const tool = createTakeScreenshotTool(ctx);
    expect(tool.name).toBe("take_screenshot");

    // Validates successfully with empty object
    const parsed = tool.inputSchema.safeParse({});
    expect(parsed.success).toBe(true);

    // Validates successfully with label
    const parsedWithLabel = tool.inputSchema.safeParse({ label: "hero" });
    expect(parsedWithLabel.success).toBe(true);
  });

  it("returns alreadyCaptured when session reports duplicate", async () => {
    vi.mocked(hashPageContent).mockResolvedValue("hash-abc");

    const ctx = makeBrowserToolContext();
    // Pre-record a screenshot so canScreenshot returns false
    ctx.session.recordScreenshot("https://example.com", "hash-abc");

    const tool = createTakeScreenshotTool(ctx);
    const result = (await tool.execute({})) as Record<string, unknown>;

    expect(result["alreadyCaptured"]).toBe(true);
  });

  it("captures screenshot and returns metadata when not duplicate", async () => {
    vi.mocked(hashPageContent).mockResolvedValue("hash-new");
    vi.mocked(prepareForScreenshot).mockResolvedValue(undefined);

    const page = mockPage();
    vi.mocked(page.url).mockReturnValue("https://example.com");
    vi.mocked(page.title).mockResolvedValue("Example Page");
    vi.mocked(page.screenshot).mockResolvedValue(Buffer.from("fake-jpeg"));

    const ctx: BrowserToolContext = {
      page,
      store: mockStore(),
      session: new CrawlSession(),
      logger: mockLogger(),
      config: { waitAfterClick: 1000, viewportWidth: 1440, viewportHeight: 1080 },
    };
    const tool = createTakeScreenshotTool(ctx);

    const result = (await tool.execute({ label: "homepage" })) as Record<
      string,
      unknown
    >;

    expect(result["alreadyCaptured"]).toBe(false);
    expect(result["url"]).toBe("https://example.com");
    expect(result["title"]).toBe("Example Page");
    expect(result["pageSeq"]).toBe(1);
    expect(typeof result["screenshotPath"]).toBe("string");
    expect(prepareForScreenshot).toHaveBeenCalledWith(page);
    expect(page.screenshot).toHaveBeenCalledWith({
      fullPage: true,
      type: "jpeg",
      quality: 80,
    });
  });
});
