import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { z } from "zod";
import type { ClaudeClient } from "../../src/ai/claude-client.js";
import type {
  FunnelCrawlOutput,
  SectionIndexEntry,
} from "../../src/workflows/funnel-crawl/schemas.js";

// ─── Sandbox SCREENSHOT_ROOT before importing any funnel-crawl module ───
const TMP_ROOT = path.join(
  os.tmpdir(),
  `sections-search-test-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);
process.env["SCREENSHOT_ROOT"] = TMP_ROOT;

const RUN_ID = "test-run-search";
const EMPTY_RUN_ID = "test-run-empty";
const CORRUPT_RUN_ID = "test-run-corrupt";

// ─── Fake ClaudeClient ───

type StructuredStub = (
  prompt: string,
  schema: z.ZodType<unknown>,
) => Promise<unknown>;

function makeFakeClient(stub: StructuredStub): ClaudeClient {
  return {
    completeStructured: (prompt: string, schema: z.ZodType<unknown>) =>
      stub(prompt, schema),
    complete: () => Promise.resolve(""),
  } as unknown as ClaudeClient;
}

// ─── Fixture builder ───

function makeEntry(
  overrides: Partial<SectionIndexEntry> = {},
): SectionIndexEntry {
  return {
    semanticSlug: "home/section__example",
    runId: RUN_ID,
    pageSeq: 1,
    pageRole: "home",
    pageUrl: "https://example.com/",
    sectionSeq: 1,
    sectionRole: "section",
    hook: "example",
    label: "Example Section",
    headingText: "Example Heading",
    bounds: { x: 0, y: 0, width: 1000, height: 500 },
    screenshotPath:
      "/screenshots/test-run-search/pages/001-home/sections/001-example.jpg",
    screenshotAbsolutePath:
      "/tmp/test-run-search/pages/001-home/sections/001-example.jpg",
    sizeBytes: 1234,
    classifiedBy: "fallback",
    ...overrides,
  };
}

function makeManifest(
  runId: string,
  entries: SectionIndexEntry[],
): FunnelCrawlOutput {
  const sectionIndex: Record<string, SectionIndexEntry> = {};
  for (const e of entries) {
    sectionIndex[e.semanticSlug] = e;
  }
  return {
    runId,
    startUrl: "https://example.com",
    manifestUrl: `/screenshots/${runId}/manifest.json`,
    manifestAbsolutePath: path.join(TMP_ROOT, runId, "manifest.json"),
    pageCount: 1,
    sectionCount: entries.length,
    pages: [],
    sectionIndex,
    classificationStats: {
      haikuOk: 0,
      haikuPartial: 0,
      fallback: entries.length,
      collisionsResolved: 0,
    },
    durationMs: 100,
  };
}

async function seedManifest(
  runId: string,
  manifest: FunnelCrawlOutput,
): Promise<void> {
  const runRoot = path.join(TMP_ROOT, runId);
  await fs.mkdir(runRoot, { recursive: true });
  await fs.writeFile(
    path.join(runRoot, "manifest.json"),
    JSON.stringify(manifest),
  );
}

async function seedCorrupt(runId: string): Promise<void> {
  const runRoot = path.join(TMP_ROOT, runId);
  await fs.mkdir(runRoot, { recursive: true });
  await fs.writeFile(path.join(runRoot, "manifest.json"), "{not valid json");
}

// ─── Test suite ───

describe("POST /workflows/funnel-crawl/runs/:runId/sections/search", () => {
  const FIXTURES: SectionIndexEntry[] = [
    makeEntry({
      semanticSlug: "home/section__hero",
      headingText: "Welcome home",
      label: "Home hero",
      sectionSeq: 1,
    }),
    makeEntry({
      semanticSlug: "pricing/section__hero",
      pageRole: "pricing",
      pageUrl: "https://example.com/pricing",
      headingText: "Pricing plans",
      label: "Pricing hero",
      sectionSeq: 2,
    }),
    makeEntry({
      semanticSlug: "about/section__story",
      pageRole: "about",
      pageUrl: "https://example.com/about",
      headingText: "Our story",
      label: "About story",
      sectionSeq: 3,
    }),
  ];

  beforeAll(async () => {
    await fs.mkdir(TMP_ROOT, { recursive: true });
    await seedManifest(RUN_ID, makeManifest(RUN_ID, FIXTURES));
    await seedManifest(EMPTY_RUN_ID, makeManifest(EMPTY_RUN_ID, []));
    await seedCorrupt(CORRUPT_RUN_ID);
  });

  afterAll(async () => {
    await fs.rm(TMP_ROOT, { recursive: true, force: true });
  });

  async function makeApp(claude: ClaudeClient) {
    const { createSectionsRoutes } = await import(
      "../../src/api/routes/sections.js"
    );
    return createSectionsRoutes({ claude });
  }

  async function postSearch(
    app: Awaited<ReturnType<typeof makeApp>>,
    runId: string,
    body: unknown,
  ): Promise<Response> {
    return app.request(
      `/workflows/funnel-crawl/runs/${runId}/sections/search`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      },
    );
  }

  it("returns strategy=haiku when the ranker succeeds", async () => {
    const claude = makeFakeClient(async () => ({
      matches: [
        { index: 1, score: 95, reasoning: "pricing hero" },
        { index: 0, score: 50, reasoning: "home hero" },
      ],
    }));
    const app = await makeApp(claude);

    const res = await postSearch(app, RUN_ID, {
      query: "pricing hero",
      topK: 2,
    });

    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      success: boolean;
      data: {
        strategy: "haiku" | "lexical";
        matches: Array<{ semanticSlug: string; rank: number }>;
      };
    };
    expect(json.success).toBe(true);
    expect(json.data.strategy).toBe("haiku");
    expect(json.data.matches).toHaveLength(2);
    expect(json.data.matches[0]!.semanticSlug).toBe("pricing/section__hero");
    expect(json.data.matches[0]!.rank).toBe(1);
  });

  it("falls back to strategy=lexical when Haiku throws", async () => {
    const claude = makeFakeClient(async () => {
      throw new Error("haiku boom");
    });
    const app = await makeApp(claude);

    const res = await postSearch(app, RUN_ID, { query: "pricing" });
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      success: boolean;
      data: { strategy: string; matches: Array<{ semanticSlug: string }> };
    };
    expect(json.success).toBe(true);
    expect(json.data.strategy).toBe("lexical");
    expect(json.data.matches.length).toBeGreaterThan(0);
    expect(json.data.matches[0]!.semanticSlug).toBe("pricing/section__hero");
  });

  it("falls back to lexical when Haiku returns zero valid matches", async () => {
    const claude = makeFakeClient(async () => ({ matches: [] }));
    const app = await makeApp(claude);

    const res = await postSearch(app, RUN_ID, { query: "about story" });
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      data: { strategy: string; matches: Array<{ semanticSlug: string }> };
    };
    expect(json.data.strategy).toBe("lexical");
    expect(json.data.matches[0]!.semanticSlug).toBe("about/section__story");
  });

  it("returns 400 on missing query", async () => {
    const claude = makeFakeClient(async () => ({ matches: [] }));
    const app = await makeApp(claude);

    const res = await postSearch(app, RUN_ID, { topK: 2 });
    expect(res.status).toBe(400);
    const json = (await res.json()) as { success: boolean; error: string };
    expect(json.success).toBe(false);
  });

  it("returns 400 when query exceeds max length", async () => {
    const claude = makeFakeClient(async () => ({ matches: [] }));
    const app = await makeApp(claude);

    const res = await postSearch(app, RUN_ID, {
      query: "x".repeat(501),
    });
    expect(res.status).toBe(400);
  });

  it("returns 400 when topK is 0", async () => {
    const claude = makeFakeClient(async () => ({ matches: [] }));
    const app = await makeApp(claude);

    const res = await postSearch(app, RUN_ID, { query: "hero", topK: 0 });
    expect(res.status).toBe(400);
  });

  it("returns 400 when topK is too large", async () => {
    const claude = makeFakeClient(async () => ({ matches: [] }));
    const app = await makeApp(claude);

    const res = await postSearch(app, RUN_ID, { query: "hero", topK: 100 });
    expect(res.status).toBe(400);
  });

  it("returns 400 when the body is not JSON", async () => {
    const claude = makeFakeClient(async () => ({ matches: [] }));
    const app = await makeApp(claude);

    const res = await app.request(
      `/workflows/funnel-crawl/runs/${RUN_ID}/sections/search`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{not valid",
      },
    );
    expect(res.status).toBe(400);
  });

  it("returns 400 on unsafe runId", async () => {
    const claude = makeFakeClient(async () => ({ matches: [] }));
    const app = await makeApp(claude);

    const res = await app.request(
      `/workflows/funnel-crawl/runs/..%2Fevil/sections/search`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ query: "hero" }),
      },
    );
    expect(res.status).toBe(400);
  });

  it("returns 404 when the manifest does not exist", async () => {
    const claude = makeFakeClient(async () => ({ matches: [] }));
    const app = await makeApp(claude);

    const res = await postSearch(app, "nonexistent-run", { query: "hero" });
    expect(res.status).toBe(404);
  });

  it("returns 404 when the manifest is corrupt", async () => {
    const claude = makeFakeClient(async () => ({ matches: [] }));
    const app = await makeApp(claude);

    const res = await postSearch(app, CORRUPT_RUN_ID, { query: "hero" });
    expect(res.status).toBe(404);
  });

  it("returns empty matches with strategy=lexical when the run has zero sections", async () => {
    const claude = makeFakeClient(async () => ({
      matches: [{ index: 0, score: 50, reasoning: "irrelevant" }],
    }));
    const app = await makeApp(claude);

    const res = await postSearch(app, EMPTY_RUN_ID, { query: "hero" });
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      data: { strategy: string; matches: unknown[] };
    };
    expect(json.data.strategy).toBe("lexical");
    expect(json.data.matches).toEqual([]);
  });

  it("includes screenshotUrl on each match", async () => {
    const claude = makeFakeClient(async () => ({
      matches: [{ index: 0, score: 90, reasoning: "hit" }],
    }));
    const app = await makeApp(claude);

    const res = await postSearch(app, RUN_ID, { query: "welcome", topK: 1 });
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      data: { matches: Array<{ screenshotUrl: string }> };
    };
    expect(json.data.matches[0]!.screenshotUrl).toBe(
      FIXTURES[0]!.screenshotPath,
    );
  });

  it("defaults topK to 3 when omitted", async () => {
    const claude = makeFakeClient(async () => ({
      matches: [
        { index: 0, score: 90, reasoning: "a" },
        { index: 1, score: 80, reasoning: "b" },
        { index: 2, score: 70, reasoning: "c" },
      ],
    }));
    const app = await makeApp(claude);

    const res = await postSearch(app, RUN_ID, { query: "anything" });
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      data: { matches: unknown[] };
    };
    expect(json.data.matches).toHaveLength(3);
  });
});
