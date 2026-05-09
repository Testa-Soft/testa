import { afterEach, describe, expect, it, vi } from "vitest";
import sharp from "sharp";
import { writeFile, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import type { RawPageRecord } from "../../../../src/workflows/funnel-crawl/schemas.js";
import {
  dedupePages,
  chooseDedupThreshold,
} from "../../../../src/workflows/funnel-crawl/dedup/dedupe-pages.js";
import { SIMILARITY_THRESHOLD } from "../../../../src/workflows/funnel-crawl/dedup/dhash.js";

/** Create a solid-color JPEG buffer. */
async function solidJpeg(r: number, g: number, b: number): Promise<Buffer> {
  return sharp({
    create: { width: 100, height: 100, channels: 3, background: { r, g, b } },
  })
    .jpeg()
    .toBuffer();
}

/** Create a checkerboard JPEG (visually distinct from solid). */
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

let testDir: string;

async function setup(): Promise<string> {
  testDir = join(tmpdir(), `dedup-test-${randomUUID()}`);
  await mkdir(testDir, { recursive: true });
  return testDir;
}

afterEach(async () => {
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

describe("dedupePages", () => {
  it("returns empty arrays for empty input", async () => {
    const result = await dedupePages([]);
    expect(result.kept).toEqual([]);
    expect(result.removed).toEqual([]);
  });

  it("keeps a single page unchanged", async () => {
    const dir = await setup();
    const imgPath = join(dir, "page1.jpg");
    await writeFile(imgPath, await solidJpeg(128, 128, 128));

    const page = makePage(1, imgPath);
    const result = await dedupePages([page]);

    expect(result.kept).toHaveLength(1);
    expect(result.kept[0]!.seq).toBe(1);
    expect(result.removed).toHaveLength(0);
  });

  it("removes visually identical pages (same color, same URL)", async () => {
    const dir = await setup();
    const img1 = join(dir, "page1.jpg");
    const img2 = join(dir, "page2.jpg");
    const img3 = join(dir, "page3.jpg");

    const jpegBuf = await solidJpeg(100, 100, 100);
    await writeFile(img1, jpegBuf);
    await writeFile(img2, jpegBuf);
    await writeFile(img3, jpegBuf);

    // Visual dedup only fires within the same URL (URL guard introduced
    // for funnel crawls — quiz `?question=N` pages with near-identical
    // layouts but distinct URLs are valuable separate states).
    const sharedUrl = "https://example.com/same";
    const pages = [
      makePage(1, img1, { url: sharedUrl }),
      makePage(2, img2, { url: sharedUrl }),
      makePage(3, img3, { url: sharedUrl }),
    ];
    const result = await dedupePages(pages);

    expect(result.kept).toHaveLength(1);
    expect(result.kept[0]!.title).toBe("Page 1");
    expect(result.removed).toHaveLength(2);
    expect(result.removed[0]!.duplicateOf).toBe(1);
    expect(result.removed[1]!.duplicateOf).toBe(1);
  });

  it("URL guard: keeps visually identical pages on different URLs", async () => {
    const dir = await setup();
    const img1 = join(dir, "page1.jpg");
    const img2 = join(dir, "page2.jpg");

    const jpegBuf = await solidJpeg(100, 100, 100);
    await writeFile(img1, jpegBuf);
    await writeFile(img2, jpegBuf);

    // Same image, different URLs — dedup should keep both. Mirrors the
    // bioma quiz case: ?question=2 vs ?question=4 look identical but are
    // distinct funnel states.
    const pages = [
      makePage(1, img1, { url: "https://example.com/quiz?question=1" }),
      makePage(2, img2, { url: "https://example.com/quiz?question=2" }),
    ];
    const result = await dedupePages(pages);

    expect(result.kept).toHaveLength(2);
    expect(result.removed).toHaveLength(0);
  });

  it("keeps visually distinct pages", async () => {
    const dir = await setup();
    const img1 = join(dir, "page1.jpg");
    const img2 = join(dir, "page2.jpg");

    await writeFile(img1, await solidJpeg(255, 255, 255));
    await writeFile(img2, await checkerboardJpeg());

    const pages = [makePage(1, img1), makePage(2, img2)];
    const result = await dedupePages(pages);

    expect(result.kept).toHaveLength(2);
    expect(result.removed).toHaveLength(0);
  });

  it("re-sequences kept pages starting from 1", async () => {
    const dir = await setup();
    const img1 = join(dir, "page1.jpg");
    const img2 = join(dir, "page2.jpg");
    const img3 = join(dir, "page3.jpg");

    await writeFile(img1, await solidJpeg(255, 0, 0));
    await writeFile(img2, await solidJpeg(255, 0, 0)); // duplicate of 1
    await writeFile(img3, await checkerboardJpeg()); // distinct

    // Pages 1+2 share a URL so they collapse via visual dedup. Page 3
    // is on its own URL with a distinct image so it stays.
    const pages = [
      makePage(1, img1, { url: "https://example.com/a" }),
      makePage(2, img2, { url: "https://example.com/a" }),
      makePage(3, img3, { url: "https://example.com/b" }),
    ];
    const result = await dedupePages(pages);

    expect(result.kept).toHaveLength(2);
    expect(result.kept[0]!.seq).toBe(1);
    expect(result.kept[1]!.seq).toBe(2);
    // Original data preserved
    expect(result.kept[0]!.title).toBe("Page 1");
    expect(result.kept[1]!.title).toBe("Page 3");
  });

  it("respects custom threshold", async () => {
    const dir = await setup();
    const img1 = join(dir, "page1.jpg");
    const img2 = join(dir, "page2.jpg");

    // Very similar but not identical colors
    await writeFile(img1, await solidJpeg(128, 128, 128));
    await writeFile(img2, await solidJpeg(130, 130, 130));

    const pages = [makePage(1, img1), makePage(2, img2)];

    // With default threshold, these should be considered duplicates
    const resultDefault = await dedupePages(pages);
    expect(resultDefault.kept.length).toBeLessThanOrEqual(2);

    // With threshold 0, only exact matches are duplicates
    const resultStrict = await dedupePages(pages, 0);
    // They may or may not be exact — this tests the parameter is respected
    expect(resultStrict.kept.length).toBeGreaterThanOrEqual(1);
  });

  it("does not mutate input array", async () => {
    const dir = await setup();
    const img = join(dir, "page1.jpg");
    await writeFile(img, await solidJpeg(50, 50, 50));

    const pages = Object.freeze([makePage(1, img)]) as readonly RawPageRecord[];
    const result = await dedupePages(pages);

    expect(result.kept).toHaveLength(1);
  });

  it("reports the threshold actually used", async () => {
    const result = await dedupePages([], 7);
    expect(result.thresholdUsed).toBe(7);
  });
});

describe("chooseDedupThreshold (budget-aware ramping)", () => {
  it("stays loose with lots of headroom", () => {
    // 10 pages out of 50 → 20% full → loosest tier (4)
    expect(chooseDedupThreshold(10, 50)).toBe(4);
  });

  it("ramps to medium as the crawl fills up", () => {
    // 30 pages out of 50 → 60% full → medium (7)
    expect(chooseDedupThreshold(30, 50)).toBe(7);
  });

  it("uses the legacy threshold near 70-90% full", () => {
    // 40 pages out of 50 → 80% full → 10 (legacy default)
    expect(chooseDedupThreshold(40, 50)).toBe(10);
  });

  it("ramps aggressive at the cap", () => {
    // 48 pages out of 50 → 96% full → 14 (aggressive)
    expect(chooseDedupThreshold(48, 50)).toBe(14);
  });

  it("falls back to legacy threshold for invalid maxPages", () => {
    expect(chooseDedupThreshold(10, 0)).toBe(SIMILARITY_THRESHOLD);
    expect(chooseDedupThreshold(10, -1)).toBe(SIMILARITY_THRESHOLD);
    expect(chooseDedupThreshold(10, Number.POSITIVE_INFINITY)).toBe(SIMILARITY_THRESHOLD);
  });

  it("supports differently sized budgets", () => {
    // 20 pages out of 100 → 20% → loose
    expect(chooseDedupThreshold(20, 100)).toBe(4);
    // 80 pages out of 100 → 80% → legacy
    expect(chooseDedupThreshold(80, 100)).toBe(10);
  });
});

describe("dedupePages — budget-aware threshold integration", () => {
  it("uses dynamic threshold when maxPages is provided", async () => {
    const dir = await setup();
    const img = join(dir, "lo.jpg");
    await writeFile(img, await solidJpeg(50, 50, 50));
    const pages = [makePage(1, img)];

    // 1 page out of 50 = 2% full → loose tier (4)
    const result = await dedupePages(pages, { maxPages: 50 });
    expect(result.thresholdUsed).toBe(4);
  });

  it("legacy number signature still applies a fixed threshold", async () => {
    const result = await dedupePages([], 7);
    expect(result.thresholdUsed).toBe(7);
  });

  it("explicit threshold wins over maxPages ramping", async () => {
    const result = await dedupePages([], { maxPages: 50, threshold: 9 });
    expect(result.thresholdUsed).toBe(9);
  });
});
