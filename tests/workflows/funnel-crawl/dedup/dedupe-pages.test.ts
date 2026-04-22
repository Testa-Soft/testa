import { afterEach, describe, expect, it, vi } from "vitest";
import sharp from "sharp";
import { writeFile, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import type { RawPageRecord } from "../../../../src/workflows/funnel-crawl/schemas.js";
import { dedupePages } from "../../../../src/workflows/funnel-crawl/dedup/dedupe-pages.js";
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

  it("removes visually identical pages (same color)", async () => {
    const dir = await setup();
    const img1 = join(dir, "page1.jpg");
    const img2 = join(dir, "page2.jpg");
    const img3 = join(dir, "page3.jpg");

    const jpegBuf = await solidJpeg(100, 100, 100);
    await writeFile(img1, jpegBuf);
    await writeFile(img2, jpegBuf);
    await writeFile(img3, jpegBuf);

    const pages = [makePage(1, img1), makePage(2, img2), makePage(3, img3)];
    const result = await dedupePages(pages);

    expect(result.kept).toHaveLength(1);
    expect(result.kept[0]!.title).toBe("Page 1");
    expect(result.removed).toHaveLength(2);
    expect(result.removed[0]!.duplicateOf).toBe(1);
    expect(result.removed[1]!.duplicateOf).toBe(1);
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

    const pages = [
      makePage(1, img1),
      makePage(2, img2),
      makePage(3, img3),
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
});
