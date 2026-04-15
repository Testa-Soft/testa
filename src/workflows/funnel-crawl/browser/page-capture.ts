import type { Page } from "playwright";
import sharp from "sharp";
import { prepareForScreenshot } from "./page-utils.js";

/**
 * Full-page screenshot capture + JPEG encoding.
 *
 * Two-step approach so that every artifact (full page + every section
 * crop) is produced from the SAME lossless PNG source and goes through
 * exactly one lossy JPEG encode. This matches the single-encode quality
 * of the old sequential `locator.screenshot({type:"jpeg"})` path while
 * enabling in-memory parallel crops via sharp.
 */

const DEFAULT_MAX_JPEG_BYTES = 10 * 1024 * 1024; // 10 MB
const DEFAULT_INITIAL_QUALITY = 85;
const DEFAULT_MIN_QUALITY = 30;
const DEFAULT_QUALITY_STEP = 15;

export interface EncodeFullPageJpegOptions {
  readonly maxBytes?: number;
  readonly initialQuality?: number;
  readonly minQuality?: number;
  readonly qualityStep?: number;
}

/**
 * Takes ONE full-page PNG screenshot. Uses the same animation-freezing
 * + opacity:0 reveal prep as the legacy JPEG helper did, so dynamic
 * pages still render a deterministic frame. The returned PNG is the
 * lossless source shared by the full-page artifact and every section
 * crop in `section-cropper.ts`.
 */
export async function takeFullPagePng(page: Page): Promise<Buffer> {
  await prepareForScreenshot(page);
  return page.screenshot({
    fullPage: true,
    type: "png",
  });
}

/**
 * Encodes a PNG buffer to JPEG, auto-reducing quality until the output
 * fits under `maxBytes` or the minimum-quality floor is reached. Single
 * lossy encode per call, same downshift semantics as the old
 * `takeFullPageScreenshot` path.
 */
export async function encodeFullPageJpeg(
  pngBuffer: Buffer,
  opts: EncodeFullPageJpegOptions = {},
): Promise<Buffer> {
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_JPEG_BYTES;
  const initialQuality = opts.initialQuality ?? DEFAULT_INITIAL_QUALITY;
  const minQuality = opts.minQuality ?? DEFAULT_MIN_QUALITY;
  const qualityStep = opts.qualityStep ?? DEFAULT_QUALITY_STEP;

  let quality = initialQuality;
  let buffer = await sharp(pngBuffer).jpeg({ quality }).toBuffer();

  while (buffer.length > maxBytes && quality > minQuality) {
    quality = Math.max(minQuality, quality - qualityStep);
    buffer = await sharp(pngBuffer).jpeg({ quality }).toBuffer();
  }

  return buffer;
}
