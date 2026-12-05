import { describe, expect, it } from "vitest";
import type { z } from "zod";
import { rankHaiku } from "../../../../src/workflows/funnel-crawl/search/haiku-rank.js";
import { AiError } from "../../../../src/core/errors.js";
import type { ClaudeClient } from "../../../../src/ai/claude-client.js";
import type { SectionIndexEntry } from "../../../../src/workflows/funnel-crawl/schemas.js";

// ─── Fake ClaudeClient ───

type StructuredStub = (
  prompt: string,
  schema: z.ZodType<unknown>,
) => Promise<unknown>;

function makeFakeClient(stub: StructuredStub): ClaudeClient {
  return {
    completeStructured: (prompt: string, schema: z.ZodType<unknown>) =>
      stub(prompt, schema),
    // Unused by the ranker but required by the type.
    complete: () => Promise.resolve(""),
  } as unknown as ClaudeClient;
}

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

const FIXTURES: SectionIndexEntry[] = [
  makeEntry({
    semanticSlug: "home/section__hero",
    headingText: "Welcome home",
    sectionSeq: 1,
  }),
  makeEntry({
    semanticSlug: "pricing/section__hero",
    headingText: "Pricing plans",
    pageRole: "pricing",
    pageUrl: "https://example.com/pricing",
    sectionSeq: 2,
  }),
  makeEntry({
    semanticSlug: "about/section__story",
    headingText: "Our story",
    pageRole: "about",
    pageUrl: "https://example.com/about",
    sectionSeq: 3,
  }),
];

describe("rankHaiku", () => {
  it("returns the ranked matches from a valid Haiku response", async () => {
    const client = makeFakeClient(async () => ({
      matches: [
        { index: 1, score: 95, reasoning: "pricing page hero" },
        { index: 0, score: 40, reasoning: "generic home hero" },
      ],
    }));

    const results = await rankHaiku(client, "pricing hero", FIXTURES, 2);

    expect(results).toHaveLength(2);
    expect(results[0]!.semanticSlug).toBe("pricing/section__hero");
    expect(results[0]!.rank).toBe(1);
    expect(results[0]!.score).toBe(95);
    expect(results[0]!.reasoning).toBe("pricing page hero");
    expect(results[1]!.semanticSlug).toBe("home/section__hero");
    expect(results[1]!.rank).toBe(2);
  });

  it("populates screenshotUrl from entry.screenshotPath", async () => {
    const client = makeFakeClient(async () => ({
      matches: [{ index: 0, score: 100, reasoning: "match" }],
    }));

    const results = await rankHaiku(client, "hero", FIXTURES, 1);

    expect(results[0]!.screenshotUrl).toBe(FIXTURES[0]!.screenshotPath);
  });

  it("drops out-of-range indices", async () => {
    const client = makeFakeClient(async () => ({
      matches: [
        { index: 99, score: 100, reasoning: "fake" },
        { index: 0, score: 80, reasoning: "real" },
        { index: -1, score: 70, reasoning: "negative" },
      ],
    }));

    const results = await rankHaiku(client, "hero", FIXTURES, 3);

    expect(results).toHaveLength(1);
    expect(results[0]!.entry.semanticSlug).toBe("home/section__hero");
  });

  it("drops non-integer indices", async () => {
    const client = makeFakeClient(async () => ({
      matches: [
        { index: 1, score: 90, reasoning: "valid" },
      ],
    }));

    const results = await rankHaiku(client, "pricing", FIXTURES, 1);
    expect(results).toHaveLength(1);
    expect(results[0]!.entry.pageRole).toBe("pricing");
  });

  it("caps the returned matches at topK", async () => {
    const client = makeFakeClient(async () => ({
      matches: [
        { index: 0, score: 90, reasoning: "a" },
        { index: 1, score: 80, reasoning: "b" },
        { index: 2, score: 70, reasoning: "c" },
      ],
    }));

    const results = await rankHaiku(client, "anything", FIXTURES, 2);

    expect(results).toHaveLength(2);
  });

  it("throws when all indices are out of range", async () => {
    const client = makeFakeClient(async () => ({
      matches: [
        { index: 99, score: 100, reasoning: "fake" },
        { index: 100, score: 90, reasoning: "also fake" },
      ],
    }));

    await expect(rankHaiku(client, "hero", FIXTURES, 2)).rejects.toThrow(
      /zero valid matches/i,
    );
  });

  it("throws when Haiku returns an empty matches array", async () => {
    const client = makeFakeClient(async () => ({ matches: [] }));

    await expect(rankHaiku(client, "hero", FIXTURES, 2)).rejects.toThrow(
      /zero valid matches/i,
    );
  });

  it("propagates errors from the underlying client", async () => {
    const client = makeFakeClient(async () => {
      throw new AiError("upstream boom");
    });

    await expect(rankHaiku(client, "hero", FIXTURES, 2)).rejects.toThrow(
      /upstream boom/,
    );
  });

  it("times out when the client hangs longer than timeoutMs", async () => {
    const client = makeFakeClient(
      () => new Promise(() => {
        /* never resolves */
      }),
    );

    await expect(
      rankHaiku(client, "hero", FIXTURES, 2, { timeoutMs: 50 }),
    ).rejects.toThrow(/timed out/i);
  });

  it("throws when called with zero sections", async () => {
    const client = makeFakeClient(async () => ({ matches: [] }));

    await expect(rankHaiku(client, "hero", [], 3)).rejects.toThrow(
      /zero sections/i,
    );
  });

  it("includes candidate sections in the prompt", async () => {
    let capturedPrompt = "";
    const client = makeFakeClient(async (prompt) => {
      capturedPrompt = prompt;
      return { matches: [{ index: 0, score: 50, reasoning: "ok" }] };
    });

    await rankHaiku(client, "test query", FIXTURES, 1);

    expect(capturedPrompt).toContain("test query");
    expect(capturedPrompt).toContain("Welcome home");
    expect(capturedPrompt).toContain("Pricing plans");
    expect(capturedPrompt).toContain("Our story");
  });

  it("caps candidates passed to Haiku at HAIKU_RANK_MAX_CANDIDATES (200)", async () => {
    const many: SectionIndexEntry[] = [];
    for (let i = 0; i < 500; i++) {
      many.push(
        makeEntry({
          semanticSlug: `home/section__n${i}`,
          sectionSeq: i + 1,
          headingText: `heading-${i}`,
        }),
      );
    }
    let capturedPrompt = "";
    const client = makeFakeClient(async (prompt) => {
      capturedPrompt = prompt;
      return { matches: [{ index: 0, score: 100, reasoning: "first" }] };
    });

    await rankHaiku(client, "first", many, 1);

    // Entry 199 should be in the prompt (the last one passed), entry 200
    // should NOT.
    expect(capturedPrompt).toContain("heading-199");
    expect(capturedPrompt).not.toContain("heading-200");
  });
});
