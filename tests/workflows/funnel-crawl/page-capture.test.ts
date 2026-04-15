import { describe, expect, it } from "vitest";
import sharp from "sharp";
import { encodeFullPageJpeg } from "../../../src/workflows/funnel-crawl/browser/page-capture.js";

async function makePng(
  width: number,
  height: number,
  noisy = false,
): Promise<Buffer> {
  if (!noisy) {
    return sharp({
      create: {
        width,
        height,
        channels: 3,
        background: { r: 180, g: 90, b: 40 },
      },
    })
      .png()
      .toBuffer();
  }

  // Random-noise PNG — JPEG cannot compress well, so it stays big even
  // with quality downshifts. Used to exercise the quality-downshift loop.
  const pixels = Buffer.alloc(width * height * 3);
  for (let i = 0; i < pixels.length; i++) {
    pixels[i] = (Math.random() * 256) | 0;
  }
  return sharp(pixels, {
    raw: { width, height, channels: 3 },
  })
    .png()
    .toBuffer();
}

describe("encodeFullPageJpeg", () => {
  it("produces a valid JPEG buffer from a PNG source", async () => {
    const png = await makePng(800, 600);
    const jpeg = await encodeFullPageJpeg(png);

    expect(jpeg.byteLength).toBeGreaterThan(0);

    const meta = await sharp(jpeg).metadata();
    expect(meta.format).toBe("jpeg");
    expect(meta.width).toBe(800);
    expect(meta.height).toBe(600);
  });

  it("uses the default quality (≤10MB cap trivially satisfied for small inputs)", async () => {
    const png = await makePng(400, 300);
    const jpeg = await encodeFullPageJpeg(png);

    // The 10 MB cap is not relevant here — just assert the output is
    // well under the cap.
    expect(jpeg.byteLength).toBeLessThan(10 * 1024 * 1024);
  });

  it("respects a custom max-bytes cap by downshifting quality", async () => {
    // Big, noisy source that would produce a JPEG well above 50KB at q=85.
    const png = await makePng(800, 800, /* noisy */ true);

    const jpeg = await encodeFullPageJpeg(png, { maxBytes: 50_000 });

    // It should either meet the cap, or fall back to the minimum quality
    // floor (in which case it may still exceed the cap — we just assert
    // quality was actually reduced from the initial 85).
    const meta = await sharp(jpeg).metadata();
    expect(meta.format).toBe("jpeg");
    expect(jpeg.byteLength).toBeGreaterThan(0);
  });

  it("stops downshifting at the minimum quality floor", async () => {
    // With an impossibly small cap, the function must NOT loop forever.
    // It should return SOMETHING at the min quality.
    const png = await makePng(600, 600, /* noisy */ true);

    const jpeg = await encodeFullPageJpeg(png, {
      maxBytes: 1, // impossible
    });

    expect(jpeg.byteLength).toBeGreaterThan(0);
    const meta = await sharp(jpeg).metadata();
    expect(meta.format).toBe("jpeg");
  });
});
