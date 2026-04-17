import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CrawlerLogger } from "../../../../src/workflows/funnel-crawl/types.js";
import type { ClaudeClient } from "../../../../src/ai/claude-client.js";

// ─── Hoisted mocks ───

const { mockCreateBrowserTools, mockToolRegistry } = vi.hoisted(() => {
  const mockToolRegistry = {
    register: vi.fn(),
    toClaudeFormat: vi.fn().mockReturnValue([]),
    execute: vi.fn(),
  };
  const mockCreateBrowserTools = vi.fn().mockReturnValue(mockToolRegistry);
  return { mockCreateBrowserTools, mockToolRegistry };
});

vi.mock(
  "../../../../src/workflows/funnel-crawl/tools/index.js",
  () => ({
    createBrowserTools: mockCreateBrowserTools,
  }),
);

vi.mock(
  "../../../../src/workflows/funnel-crawl/agent-prompt.js",
  () => ({
    buildCrawlerSystemPrompt: () => "You are a test crawler.",
    CRAWLER_SYSTEM_PROMPT: "You are a test crawler.",
  }),
);

import { escalateToAgent } from "../../../../src/workflows/funnel-crawl/crawler/agent-escalation.js";

function makeMockClaude(): ClaudeClient {
  return {
    complete: vi.fn().mockResolvedValue("Done exploring."),
    completeStructured: vi.fn(),
  } as unknown as ClaudeClient;
}

function makeMockLogger(): CrawlerLogger {
  return {
    info: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
  };
}

function makeMockPage(url = "https://example.com/page1") {
  return {
    url: vi.fn().mockReturnValue(url),
  } as any;
}

function makeMockSession(pages: any[] = [], visitedUrls: string[] = []) {
  return {
    getPages: vi.fn().mockReturnValue(pages),
    getVisitedUrls: vi.fn().mockReturnValue(visitedUrls),
  } as any;
}

function makeMockStore() {
  return {} as any;
}

const defaultConfig = {
  waitAfterClick: 1000,
  viewportWidth: 1440,
  viewportHeight: 1080,
};

describe("escalateToAgent", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns madeProgress=true when URL changes", async () => {
    const claude = makeMockClaude();
    const page = makeMockPage("https://example.com/page1");
    const logger = makeMockLogger();
    const session = makeMockSession([], []);

    // After agent runs, URL has changed
    page.url
      .mockReturnValueOnce("https://example.com/page1") // urlBefore
      .mockReturnValue("https://example.com/page2");     // urlAfter

    const result = await escalateToAgent({
      claude,
      page,
      store: makeMockStore(),
      session,
      logger,
      config: defaultConfig,
      url: "https://example.com/page1",
      failedActions: [],
    });

    expect(result.madeProgress).toBe(true);
  });

  it("returns madeProgress=true when session page count increases", async () => {
    const claude = makeMockClaude();
    const page = makeMockPage("https://example.com/page1");
    const logger = makeMockLogger();

    // URL stays the same but page count increases
    const pagesBefore = [{ seq: 1 }];
    const pagesAfter = [{ seq: 1 }, { seq: 2 }];
    const session = makeMockSession(pagesBefore, []);

    // First call returns pagesBefore, second returns pagesAfter
    session.getPages
      .mockReturnValueOnce(pagesBefore)
      .mockReturnValue(pagesAfter);

    const result = await escalateToAgent({
      claude,
      page,
      store: makeMockStore(),
      session,
      logger,
      config: defaultConfig,
      url: "https://example.com/page1",
      failedActions: [],
    });

    expect(result.madeProgress).toBe(true);
  });

  it("returns madeProgress=false when nothing changes", async () => {
    const claude = makeMockClaude();
    const page = makeMockPage("https://example.com/page1");
    const logger = makeMockLogger();
    const pages = [{ seq: 1 }];
    const session = makeMockSession(pages, []);

    const result = await escalateToAgent({
      claude,
      page,
      store: makeMockStore(),
      session,
      logger,
      config: defaultConfig,
      url: "https://example.com/page1",
      failedActions: [],
    });

    expect(result.madeProgress).toBe(false);
  });

  it("returns madeProgress=false on error when no progress was made", async () => {
    const claude = makeMockClaude();
    (claude.complete as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error("API rate limit"),
    );

    const page = makeMockPage("https://example.com/page1");
    const logger = makeMockLogger();
    const session = makeMockSession([], []);

    const result = await escalateToAgent({
      claude,
      page,
      store: makeMockStore(),
      session,
      logger,
      config: defaultConfig,
      url: "https://example.com/page1",
      failedActions: [],
    });

    expect(result.madeProgress).toBe(false);
    expect(logger.warning).toHaveBeenCalledWith(
      expect.stringContaining("Agent escalation error"),
    );
  });

  it("returns madeProgress=true on maxRounds error when pages were captured", async () => {
    const claude = makeMockClaude();
    (claude.complete as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error("Max tool-calling rounds exceeded"),
    );

    const page = makeMockPage("https://example.com/page1");
    const logger = makeMockLogger();
    const pagesBefore = [{ seq: 1 }];
    const pagesAfter = [{ seq: 1 }, { seq: 2 }, { seq: 3 }];
    const session = makeMockSession(pagesBefore, []);
    session.getPages
      .mockReturnValueOnce(pagesBefore)
      .mockReturnValue(pagesAfter);

    const result = await escalateToAgent({
      claude,
      page,
      store: makeMockStore(),
      session,
      logger,
      config: defaultConfig,
      url: "https://example.com/page1",
      failedActions: [],
    });

    expect(result.madeProgress).toBe(true);
  });

  it("passes correct system prompt and maxRounds", async () => {
    const claude = makeMockClaude();
    const page = makeMockPage("https://example.com/page1");
    const session = makeMockSession([], []);

    await escalateToAgent({
      claude,
      page,
      store: makeMockStore(),
      session,
      logger: makeMockLogger(),
      config: defaultConfig,
      url: "https://example.com/page1",
      failedActions: [],
    });

    expect(claude.complete).toHaveBeenCalledOnce();
    const [, options] = (claude.complete as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(options.system).toBe("You are a test crawler.");
    expect(options.maxRounds).toBe(3);
    expect(options.tools).toBe(mockToolRegistry);
  });

  it("passes onRound callback through to claude.complete", async () => {
    const claude = makeMockClaude();
    const page = makeMockPage("https://example.com/page1");
    const session = makeMockSession([], []);
    const onRound = vi.fn();

    await escalateToAgent({
      claude,
      page,
      store: makeMockStore(),
      session,
      logger: makeMockLogger(),
      config: defaultConfig,
      url: "https://example.com/page1",
      failedActions: [],
      onRound,
    });

    expect(claude.complete).toHaveBeenCalledOnce();
    const [, options] = (claude.complete as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(options.onRound).toBe(onRound);
  });

  it("includes failedActions and visitedUrls in prompt", async () => {
    const claude = makeMockClaude();
    const page = makeMockPage("https://example.com/quiz");
    const session = makeMockSession([], [
      "https://example.com",
      "https://example.com/start",
    ]);

    await escalateToAgent({
      claude,
      page,
      store: makeMockStore(),
      session,
      logger: makeMockLogger(),
      config: defaultConfig,
      url: "https://example.com/quiz",
      failedActions: ["click:Start Quiz", "click:Begin"],
    });

    const [prompt] = (claude.complete as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(prompt).toContain("https://example.com/quiz");
    expect(prompt).toContain("click:Start Quiz");
    expect(prompt).toContain("click:Begin");
    expect(prompt).toContain("https://example.com");
    expect(prompt).toContain("https://example.com/start");
  });

  it("returns madeProgress=false on timeout when no progress was made", async () => {
    const claude = makeMockClaude();
    // Simulate a slow agent that takes longer than the 15s timeout
    (claude.complete as ReturnType<typeof vi.fn>).mockImplementation(
      () => new Promise((resolve) => setTimeout(resolve, 60_000)),
    );

    const page = makeMockPage("https://example.com/page1");
    const logger = makeMockLogger();
    const session = makeMockSession([], []);

    vi.useFakeTimers();
    const resultPromise = escalateToAgent({
      claude,
      page,
      store: makeMockStore(),
      session,
      logger,
      config: defaultConfig,
      url: "https://example.com/page1",
      failedActions: [],
    });

    // Advance past the 15s timeout
    await vi.advanceTimersByTimeAsync(16_000);
    const result = await resultPromise;
    vi.useRealTimers();

    expect(result.madeProgress).toBe(false);
    expect(logger.warning).toHaveBeenCalledWith(
      expect.stringContaining("Agent timeout"),
    );
  });

  it("includes tier2Attempts in prompt when provided", async () => {
    const claude = makeMockClaude();
    const page = makeMockPage("https://example.com/quiz");
    const session = makeMockSession([], []);

    await escalateToAgent({
      claude,
      page,
      store: makeMockStore(),
      session,
      logger: makeMockLogger(),
      config: defaultConfig,
      url: "https://example.com/quiz",
      failedActions: [],
      tier2Attempts: [
        { actionSummary: "click:Option A", reasoning: "Selected first option" },
        { actionSummary: "click:Continue, fill:email=test@test.com", reasoning: "Tried filling email" },
      ],
    });

    const [prompt] = (claude.complete as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(prompt).toContain("The LLM tried 2 different approaches, all failed:");
    expect(prompt).toContain("Attempt 1: [click:Option A]");
    expect(prompt).toContain("Attempt 2: [click:Continue, fill:email=test@test.com]");
    expect(prompt).toContain("Try a completely different approach");
  });

  it("omits tier2Attempts section when empty", async () => {
    const claude = makeMockClaude();
    const page = makeMockPage("https://example.com/quiz");
    const session = makeMockSession([], []);

    await escalateToAgent({
      claude,
      page,
      store: makeMockStore(),
      session,
      logger: makeMockLogger(),
      config: defaultConfig,
      url: "https://example.com/quiz",
      failedActions: [],
      tier2Attempts: [],
    });

    const [prompt] = (claude.complete as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(prompt).not.toContain("The LLM tried");
    expect(prompt).not.toContain("completely different approach");
  });

  it("creates BrowserToolContext with correct config", async () => {
    const claude = makeMockClaude();
    const page = makeMockPage();
    const store = makeMockStore();
    const session = makeMockSession([], []);
    const logger = makeMockLogger();

    await escalateToAgent({
      claude,
      page,
      store,
      session,
      logger,
      config: defaultConfig,
      url: "https://example.com",
      failedActions: [],
    });

    expect(mockCreateBrowserTools).toHaveBeenCalledOnce();
    const ctx = mockCreateBrowserTools.mock.calls[0]![0];
    expect(ctx.page).toBe(page);
    expect(ctx.store).toBe(store);
    expect(ctx.session).toBe(session);
    expect(ctx.logger).toBe(logger);
    expect(ctx.config).toEqual(defaultConfig);
  });
});
