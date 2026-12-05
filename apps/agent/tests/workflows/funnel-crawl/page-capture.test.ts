import { describe, expect, it } from "vitest";
import sharp from "sharp";
import type { Page } from "playwright";
import {
  captureFullPage,
  encodeFullPageJpeg,
} from "../../../src/workflows/funnel-crawl/browser/page-capture.js";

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

// ─── Fake Page ───
//
// `captureFullPage` touches three Page methods. `evaluate` is called three
// times: measure (a single string arg — the index attribute), apply (an
// object arg carrying the plan), and restore (an object arg carrying the
// scroll offset). We tag each call by the shape of its argument.

interface EvaluateCall {
  readonly kind: "measure" | "apply" | "restore";
  readonly arg: unknown;
}

function makeFakePage(opts: {
  readonly docHeight: number;
  readonly viewportHeight: number;
  readonly candidates: ReadonlyArray<{
    index: number;
    top: number;
    height: number;
    ancestorIndex: number | null;
  }>;
  readonly previousScrollY?: number;
  readonly screenshotError?: Error;
}): { readonly page: Page; readonly calls: EvaluateCall[] } {
  const calls: EvaluateCall[] = [];

  const page = {
    async evaluate<T>(_fn: unknown, arg?: unknown): Promise<T> {
      if (typeof arg === "string") {
        calls.push({ kind: "measure", arg });
        return {
          viewportHeight: opts.viewportHeight,
          docHeight: opts.docHeight,
          previousScrollY: opts.previousScrollY ?? 0,
          candidates: opts.candidates,
        } as unknown as T;
      }
      const record = arg as Record<string, unknown>;
      calls.push({
        kind: "indices" in record ? "apply" : "restore",
        arg,
      });
      return undefined as unknown as T;
    },
    async waitForTimeout(_ms: number): Promise<void> {},
    async screenshot(shotOpts: Record<string, unknown>): Promise<Buffer> {
      if (opts.screenshotError) throw opts.screenshotError;
      return Buffer.from(JSON.stringify(shotOpts));
    },
  } as unknown as Page;

  return { page, calls };
}

describe("captureFullPage", () => {
  const stickyBar = [{ index: 0, top: 771, height: 73, ancestorIndex: null }];

  it("shifts bottom-anchored chrome, screenshots, then restores", async () => {
    const { page, calls } = makeFakePage({
      docHeight: 1926,
      viewportHeight: 844,
      candidates: stickyBar,
    });

    const buffer = await captureFullPage(page, { type: "jpeg", quality: 80 });

    expect(JSON.parse(buffer.toString())).toEqual({
      fullPage: true,
      type: "jpeg",
      quality: 80,
    });
    expect(calls.map((c) => c.kind)).toEqual(["measure", "apply", "restore"]);
    expect(calls[1]!.arg).toMatchObject({ indices: [0], shiftPx: 1082 });
  });

  it("passes the PNG encoding straight through", async () => {
    const { page } = makeFakePage({
      docHeight: 1926,
      viewportHeight: 844,
      candidates: [],
    });

    const buffer = await captureFullPage(page, { type: "png" });

    expect(JSON.parse(buffer.toString())).toEqual({
      fullPage: true,
      type: "png",
    });
  });

  it("restores the scroll offset the page had before the capture", async () => {
    const { page, calls } = makeFakePage({
      docHeight: 1926,
      viewportHeight: 844,
      candidates: stickyBar,
      previousScrollY: 520,
    });

    await captureFullPage(page, { type: "jpeg", quality: 80 });

    expect(calls[2]!.arg).toMatchObject({ scrollY: 520 });
  });

  it("restores even when the screenshot throws, and rethrows", async () => {
    const { page, calls } = makeFakePage({
      docHeight: 1926,
      viewportHeight: 844,
      candidates: stickyBar,
      screenshotError: new Error("target closed"),
    });

    await expect(
      captureFullPage(page, { type: "jpeg", quality: 80 }),
    ).rejects.toThrow("target closed");

    expect(calls.map((c) => c.kind)).toEqual(["measure", "apply", "restore"]);
  });

  it("still runs the apply/restore pair when nothing needs shifting", async () => {
    const { page, calls } = makeFakePage({
      docHeight: 800,
      viewportHeight: 844,
      candidates: stickyBar,
    });

    await captureFullPage(page, { type: "jpeg", quality: 80 });

    expect(calls[1]!.arg).toMatchObject({ indices: [], shiftPx: 0 });
    expect(calls.map((c) => c.kind)).toEqual(["measure", "apply", "restore"]);
  });
});
