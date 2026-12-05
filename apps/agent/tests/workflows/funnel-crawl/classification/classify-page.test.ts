import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  classifyPage,
  classifyPageSpec,
  isClassifyFallback,
  toClassifyPageInput,
  CLASSIFY_PAGE_TOOL_NAME,
} from "../../../../src/workflows/funnel-crawl/classification/classify-page.js";
import { _resetWarnedKeysForTests } from "../../../../src/workflows/funnel-crawl/llm/run-scout.js";
import type {
  RawPageRecord,
  RawSectionRecord,
} from "../../../../src/workflows/funnel-crawl/schemas.js";
import {
  makeFakeAnthropic,
  toolUseBlock,
  textOnlyBlock,
  erroringAnthropic,
} from "./fake-anthropic.js";

beforeEach(() => {
  _resetWarnedKeysForTests();
  vi.spyOn(console, "warn").mockImplementation(() => {}).mockClear();
});

// Skip the harness's real exponential backoff so error paths don't
// take 60+ seconds per test case.
const INSTANT_OPTIONS = {
  sleep: () => Promise.resolve(),
  backoffMs: () => 0,
  maxRetries: 0,
};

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

describe("toClassifyPageInput", () => {
  it("strips bounds / screenshotPath / other positional data", () => {
    const page = makePage({
      url: "https://a.com/pricing",
      title: "Pricing",
      pageType: "landing",
      sections: [
        makeSection({ seq: 1, label: "hero", headingText: "Welcome" }),
      ],
    });
    const input = toClassifyPageInput(page);
    expect(input).toEqual({
      url: "https://a.com/pricing",
      title: "Pricing",
      pageType: "landing",
      sections: [
        {
          seq: 1,
          label: "hero",
          tag: "section",
          headingText: "Welcome",
          elementCount: 10,
        },
      ],
    });
    // Double-check that raw-only fields aren't leaking.
    const firstSection = input.sections[0] as Record<string, unknown>;
    expect(firstSection["bounds"]).toBeUndefined();
    expect(firstSection["screenshotPath"]).toBeUndefined();
  });

  it("omits headingText and role when undefined", () => {
    const page = makePage({
      sections: [makeSection({ seq: 1, headingText: undefined, role: undefined })],
    });
    const input = toClassifyPageInput(page);
    const s = input.sections[0] as Record<string, unknown>;
    expect("headingText" in s).toBe(false);
    expect("role" in s).toBe(false);
  });
});

describe("classifyPageSpec shape", () => {
  it("exposes the correct tool name and system prompt", () => {
    expect(classifyPageSpec.toolName).toBe(CLASSIFY_PAGE_TOOL_NAME);
    expect(classifyPageSpec.toolDescription).toMatch(/classify/i);
    expect(classifyPageSpec.systemPrompt).toContain("pageRole");
    expect(classifyPageSpec.systemPrompt).toContain("sectionRole");
  });

  it("buildUserMessage serializes the input page as JSON", () => {
    const page = makePage({
      url: "https://a.com/",
      title: "Home",
      sections: [makeSection({ seq: 1, label: "hero" })],
    });
    const msg = classifyPageSpec.buildUserMessage(toClassifyPageInput(page));
    expect(msg).toContain("https://a.com/");
    expect(msg).toContain("Home");
    expect(msg).toContain("hero");
  });
});

describe("classifyPage — happy path", () => {
  it("returns the parsed LLM response when schema-valid", async () => {
    const page = makePage({
      sections: [
        makeSection({ seq: 1, label: "hero" }),
        makeSection({ seq: 2, label: "features" }),
      ],
    });
    const { client, create } = makeFakeAnthropic(() =>
      toolUseBlock(CLASSIFY_PAGE_TOOL_NAME, {
        pageRole: "home",
        sections: [
          { sectionSeq: 1, sectionRole: "hero", hook: "welcome" },
          { sectionSeq: 2, sectionRole: "features", hook: "benefits" },
        ],
      }),
    );

    const result = await classifyPage(page, client, "test-model", INSTANT_OPTIONS);

    expect(result.pageRole).toBe("home");
    expect(result.sections).toHaveLength(2);
    expect(result.sections[0]).toEqual({
      sectionSeq: 1,
      sectionRole: "hero",
      hook: "welcome",
    });
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("propagates the tool_name to the Anthropic create call", async () => {
    const { client, create } = makeFakeAnthropic(() =>
      toolUseBlock(CLASSIFY_PAGE_TOOL_NAME, {
        pageRole: "other",
        sections: [],
      }),
    );
    await classifyPage(makePage(), client, "test-model", INSTANT_OPTIONS);
    const createCall = create.mock.calls[0]?.[0] as {
      tool_choice: { type: string; name: string };
      tools: Array<{ name: string }>;
    };
    expect(createCall.tool_choice.name).toBe(CLASSIFY_PAGE_TOOL_NAME);
    expect(createCall.tools[0]?.name).toBe(CLASSIFY_PAGE_TOOL_NAME);
  });
});

describe("classifyPage — fallback paths", () => {
  it("returns empty fallback when the model emits text only", async () => {
    const { client } = makeFakeAnthropic(() =>
      textOnlyBlock("sorry no tool call"),
    );
    const result = await classifyPage(
      makePage(),
      client,
      "test-model",
      INSTANT_OPTIONS,
    );
    expect(result.pageRole).toBe("other");
    expect(result.sections).toEqual([]);
    expect(isClassifyFallback(result)).toBe(true);
  });

  it("returns empty fallback when schema parsing fails", async () => {
    const { client } = makeFakeAnthropic(() =>
      toolUseBlock(CLASSIFY_PAGE_TOOL_NAME, {
        pageRole: "NOT_IN_VOCAB",
        sections: [],
      }),
    );
    const result = await classifyPage(
      makePage(),
      client,
      "test-model",
      INSTANT_OPTIONS,
    );
    expect(result.pageRole).toBe("other");
    expect(result.sections).toEqual([]);
    expect(isClassifyFallback(result)).toBe(true);
  });

  it("returns empty fallback when the API throws", async () => {
    const { client } = erroringAnthropic({
      message: "Could not resolve authentication method",
      name: "AuthenticationError",
    });
    const result = await classifyPage(
      makePage(),
      client,
      "test-model",
      INSTANT_OPTIONS,
    );
    expect(isClassifyFallback(result)).toBe(true);
  });
});

describe("isClassifyFallback", () => {
  it("detects the empty sentinel", () => {
    expect(
      isClassifyFallback({ pageRole: "other", sections: [] }),
    ).toBe(true);
  });

  it("rejects a real LLM response", () => {
    expect(
      isClassifyFallback({
        pageRole: "home",
        sections: [{ sectionSeq: 1, sectionRole: "hero", hook: "welcome" }],
      }),
    ).toBe(false);
  });

  it("treats 'other' with zero sections as fallback even if LLM-origin", () => {
    // This is documented as a known edge case — functionally identical
    // to fallback, so behaving identically is correct.
    expect(
      isClassifyFallback({ pageRole: "other", sections: [] }),
    ).toBe(true);
  });
});
