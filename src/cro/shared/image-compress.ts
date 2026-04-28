/**
 * Image compression for CRO analysis — resize + quality reduction for
 * sending screenshots to vision models without burning excessive tokens.
 */

import sharp from "sharp";

const MAX_WIDTH = 1024;
const JPEG_QUALITY = 65;

/**
 * Compress a screenshot buffer for vision model analysis.
 *
 * - Resizes to max 1024px width (preserves aspect ratio)
 * - Re-encodes as JPEG at quality 65
 * - Passes through images that are already small enough (still re-encodes)
 */
export async function compressForAnalysis(buffer: Buffer): Promise<Buffer> {
  return sharp(buffer)
    .resize({ width: MAX_WIDTH, withoutEnlargement: true })
    .jpeg({ quality: JPEG_QUALITY })
    .toBuffer();
}
