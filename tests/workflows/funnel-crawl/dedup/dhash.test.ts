import { describe, expect, it } from "vitest";
import sharp from "sharp";
import {
  computeDHash,
  hammingDistance,
  SIMILARITY_THRESHOLD,
} from "../../../../src/workflows/funnel-crawl/dedup/dhash.js";

/** Create a solid-color JPEG buffer. */
async function solidImage(
  r: number,
  g: number,
  b: number,
  width = 100,
  height = 100,
): Promise<Buffer> {
  return sharp({
    create: { width, height, channels: 3, background: { r, g, b } },
  })
    .jpeg()
    .toBuffer();
}

/**
 * Create a checkerboard JPEG (alternating black/white blocks).
 * This produces a very different dHash from a solid image since
 * adjacent pixels alternate between dark and bright.
 */
async function checkerboardImage(
  width = 100,
  height = 100,
  blockSize = 12,
): Promise<Buffer> {
  const pixels = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const isWhite =
        (Math.floor(x / blockSize) + Math.floor(y / blockSize)) % 2 === 0;
      const val = isWhite ? 255 : 0;
      const idx = (y * width + x) * 3;
      pixels[idx] = val;
      pixels[idx + 1] = val;
      pixels[idx + 2] = val;
    }
  }
  return sharp(pixels, { raw: { width, height, channels: 3 } })
    .jpeg({ quality: 95 })
    .toBuffer();
}

describe("computeDHash", () => {
  it("returns a bigint", async () => {
    const buf = await solidImage(128, 128, 128);
    const hash = await computeDHash(buf);
    expect(typeof hash).toBe("bigint");
  });

  it("produces identical hashes for identical images", async () => {
    const buf = await solidImage(200, 100, 50);
    const h1 = await computeDHash(buf);
    const h2 = await computeDHash(buf);
    expect(h1).toBe(h2);
  });

  it("produces similar hashes for slightly different solid colors", async () => {
    const buf1 = await solidImage(128, 128, 128);
    const buf2 = await solidImage(130, 130, 130);
    const h1 = await computeDHash(buf1);
    const h2 = await computeDHash(buf2);
    expect(hammingDistance(h1, h2)).toBeLessThanOrEqual(SIMILARITY_THRESHOLD);
  });

  it("produces different hashes for very different images", async () => {
    const solid = await solidImage(255, 255, 255);
    const checker = await checkerboardImage();
    const h1 = await computeDHash(solid);
    const h2 = await computeDHash(checker);
    expect(hammingDistance(h1, h2)).toBeGreaterThan(SIMILARITY_THRESHOLD);
  });

  it("hash is within 64-bit range", async () => {
    const buf = await checkerboardImage();
    const hash = await computeDHash(buf);
    expect(hash).toBeGreaterThanOrEqual(0n);
    expect(hash).toBeLessThan(1n << 64n);
  });
});

describe("hammingDistance", () => {
  it("returns 0 for identical values", () => {
    expect(hammingDistance(0n, 0n)).toBe(0);
    expect(hammingDistance(42n, 42n)).toBe(0);
  });

  it("counts differing bits correctly", () => {
    // 0b0001 vs 0b0010 → 2 bits differ
    expect(hammingDistance(1n, 2n)).toBe(2);
    // 0b1111 vs 0b0000 → 4 bits differ
    expect(hammingDistance(15n, 0n)).toBe(4);
  });

  it("is symmetric", () => {
    const a = 0xDEADBEEFn;
    const b = 0xCAFEBABEn;
    expect(hammingDistance(a, b)).toBe(hammingDistance(b, a));
  });

  it("maxes out at 64 for fully inverted 64-bit values", () => {
    const allOnes = (1n << 64n) - 1n;
    expect(hammingDistance(0n, allOnes)).toBe(64);
  });
});

describe("SIMILARITY_THRESHOLD", () => {
  it("is a reasonable value (1-15 out of 64)", () => {
    expect(SIMILARITY_THRESHOLD).toBeGreaterThanOrEqual(1);
    expect(SIMILARITY_THRESHOLD).toBeLessThanOrEqual(15);
  });
});
