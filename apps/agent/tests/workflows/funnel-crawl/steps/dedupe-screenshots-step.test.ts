import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import sharp from "sharp";
import { writeFile, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { createAgentContext } from "../../../../src/core/agent-context.js";
import { dedupeScreenshotsStep } from "../../../../src/workflows/funnel-crawl/steps/dedupe-screenshots-step.js";
import type {
  CrawlStepOutput,
  RawPageRecord,
} from "../../../../src/workflows/funnel-crawl/schemas.js";

let testDir: string;

async function solidJpeg(r: number, g: number, b: number): Promise<Buffer> {
  return sharp({
    create: { width: 100, height: 100, channels: 3, background: { r, g, b } },
  })
    .jpeg()
    .toBuffer();
}

async function checkerboardJpeg(): Promise<Buffer> {
  const w = 100;
  const h = 100;
  const blockSize = 12;
  const pixels = Buffer.alloc(w * h * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const isWhite =
        (Math.floor(x / blockSize) + Math.floor(y / blockSize)) % 2 === 0;
      const val = isWhite ? 255 : 0;
      const idx = (y * w + x) * 3;
      pixels[idx] = val;
      pixels[idx + 1] = val;
      pixels[idx + 2] = val;
    }
  }
  return sharp(pixels, { raw: { width: w, height: h, channels: 3 } })
    .jpeg({ quality: 95 })
    .toBuffer();
}

beforeEach(async () => {
  testDir = join(tmpdir(), `dedup-step-test-${randomUUID()}`);
  await mkdir(testDir, { recursive: true });
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(async () => {
  vi.restoreAllMocks();
  if (testDir) {
    await rm(testDir, { recursive: true, force: true });
  }
});

function makePage(
  seq: number,
  absPath: string,
  overrides: Partial<RawPageRecord> = {},
): RawPageRecord {
  return {
    seq,
    url: `https://example.com/page-${seq}`,
    title: `Page ${seq}`,
    pageType: "landing",
    pathString: `example.com/page-${seq}`,
    depth: 0,
    isTerminal: false,
    reasoning: "test",
    fullPageScreenshot: `pages/${seq}/full.jpg`,
    fullPageScreenshotAbsolutePath: absPath,
    fullPageSizeBytes: 10_000,
    sections: [],
    actions: [],
    capturedAt: new Date().toISOString(),
    ...overrides,
  };
}

function makeCrawlOutput(pages: RawPageRecord[]): CrawlStepOutput {
  return {
    runId: "test-run",
    startUrl: "https://example.com/",
    pages,
    cacheStats: { cacheHits: 0, cacheMisses: pages.length, cacheSize: 0 },
    durationMs: 1000,
  };
}

function contextWithCrawlOutput(output: CrawlStepOutput) {
  return createAgentContext({
    runId: output.runId,
    workflowName: "funnel-crawl",
  }).withStepResult("crawl-funnel", {
    stepId: "crawl-funnel",
    status: "completed",
    output,
    startedAt: new Date(),
  });
}

describe("dedupeScreenshotsStep", () => {
  it("throws StepError when crawl-funnel output is missing", async () => {
    const ctx = createAgentContext({
      runId: "test",
      workflowName: "funnel-crawl",
    });
    await expect(dedupeScreenshotsStep.execute({}, ctx)).rejects.toThrow(
      /crawl-funnel step produced no output/,
    );
  });

  it("removes visually duplicate pages (same URL)", async () => {
    const img1 = join(testDir, "page1.jpg");
    const img2 = join(testDir, "page2.jpg");
    const img3 = join(testDir, "page3.jpg");

    const sameBuf = await solidJpeg(100, 100, 100);
    await writeFile(img1, sameBuf);
    await writeFile(img2, sameBuf);
    await writeFile(img3, await checkerboardJpeg());

    // dedupePages now requires same URL for visual dedup. Pages 1+2
    // share a URL → collapse via visual hash; page 3 has its own URL +
    // distinct image so it stays.
    const output = makeCrawlOutput([
      makePage(1, img1, { url: "https://example.com/a" }),
      makePage(2, img2, { url: "https://example.com/a" }),
      makePage(3, img3, { url: "https://example.com/b" }),
    ]);
    const ctx = contextWithCrawlOutput(output);

    const result = await dedupeScreenshotsStep.execute({}, ctx);
    expect(result.pages).toHaveLength(2);
    expect(result.pages[0]!.seq).toBe(1);
    expect(result.pages[1]!.seq).toBe(2);
    expect(result.runId).toBe("test-run");
    expect(result.startUrl).toBe("https://example.com/");
  });

  it("passes through all pages when DEDUPE_SCREENSHOTS=false", async () => {
    const img1 = join(testDir, "page1.jpg");
    const img2 = join(testDir, "page2.jpg");

    const sameBuf = await solidJpeg(100, 100, 100);
    await writeFile(img1, sameBuf);
    await writeFile(img2, sameBuf);

    const output = makeCrawlOutput([makePage(1, img1), makePage(2, img2)]);
    const ctx = contextWithCrawlOutput(output);

    const originalEnv = process.env["DEDUPE_SCREENSHOTS"];
    try {
      process.env["DEDUPE_SCREENSHOTS"] = "false";
      const result = await dedupeScreenshotsStep.execute({}, ctx);
      // Both pages kept despite being identical
      expect(result.pages).toHaveLength(2);
    } finally {
      if (originalEnv === undefined) {
        delete process.env["DEDUPE_SCREENSHOTS"];
      } else {
        process.env["DEDUPE_SCREENSHOTS"] = originalEnv;
      }
    }
  });

  it("preserves cacheStats and runId in output", async () => {
    const img = join(testDir, "page1.jpg");
    await writeFile(img, await solidJpeg(50, 50, 50));

    const output = makeCrawlOutput([makePage(1, img)]);
    output.cacheStats = { cacheHits: 5, cacheMisses: 3, cacheSize: 8 };
    const ctx = contextWithCrawlOutput(output);

    const result = await dedupeScreenshotsStep.execute({}, ctx);
    expect(result.cacheStats).toEqual({
      cacheHits: 5,
      cacheMisses: 3,
      cacheSize: 8,
    });
    expect(result.runId).toBe("test-run");
  });

  it("has correct step metadata", () => {
    expect(dedupeScreenshotsStep.id).toBe("dedupe-screenshots");
    expect(dedupeScreenshotsStep.dependencies).toEqual(["crawl-funnel"]);
  });
});
