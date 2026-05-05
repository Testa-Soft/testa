/**
 * Image compression for CRO analysis — resize + quality reduction for
 * sending screenshots to vision models without burning excessive tokens.
 */

import sharp from "sharp";

const MAX_WIDTH = 1024;
// Anthropic rejects any image dimension over 8000 px with
// `messages.0.content.0.image.source.base64.data: At least one of the image
// dimensions exceed max allowed size: 8000 pixels`. Long full-page screenshots
// (1024 × 30000) routinely tripped this. 7800 leaves headroom.
const MAX_HEIGHT = 7800;
const JPEG_QUALITY = 65;

// Tile defaults — covers up to 4 × (7800 - 200) = 30 400 px tall pages
// before the tail gets cropped.
const TILE_HEIGHT_PX = 7800;
const TILE_OVERLAP_PX = 200;
const MAX_TILES = 4;

/**
 * Compress a screenshot buffer for vision model analysis.
 *
 * - Bounds both axes (1024 × 7800) preserving aspect ratio.
 * - Re-encodes as JPEG at quality 65.
 * - Passes through images that are already small enough (still re-encodes).
 *
 * For tall pages this squishes the aspect ratio (a 1024 × 30 000 page
 * collapses to 266 × 7800, making the page essentially unreadable). Use
 * `compressForAnalysisToTiles` instead for vision calls that should keep
 * the native width.
 */
export async function compressForAnalysis(buffer: Buffer): Promise<Buffer> {
  return sharp(buffer)
    .resize({
      width: MAX_WIDTH,
      height: MAX_HEIGHT,
      fit: "inside",
      withoutEnlargement: true,
    })
    .jpeg({ quality: JPEG_QUALITY })
    .toBuffer();
}

/**
 * Compress + slice a tall screenshot into top-to-bottom tiles that each
 * fit Anthropic's per-image dimension cap. Width is clamped to 1024;
 * tiles share `TILE_OVERLAP_PX` so the model has continuity at seams.
 *
 * Behaviour:
 *  - Image short enough → single-element array (same as `compressForAnalysis`).
 *  - Image taller than `TILE_HEIGHT_PX` → up to `MAX_TILES` tiles, each
 *    `TILE_HEIGHT_PX` tall except possibly the last (which stops at the
 *    image bottom).
 *  - Image taller than `MAX_TILES` covers → tail beyond the last tile is
 *    discarded; the model sees up to `MAX_TILES × (TILE_HEIGHT_PX -
 *    TILE_OVERLAP_PX) + TILE_OVERLAP_PX` ≈ 30 400 px of page.
 *
 * Caller is expected to label the tiles in the prompt so the model knows
 * they're slices of one page (top-to-bottom) — e.g. "the next N images
 * are tiles 1..N of one page".
 */
export async function compressForAnalysisToTiles(
  buffer: Buffer,
): Promise<Buffer[]> {
  // Step 1: width-clamp to MAX_WIDTH while preserving aspect ratio. We do
  // NOT cap height here — that's what `extract` does below.
  const widthClamped = await sharp(buffer)
    .resize({ width: MAX_WIDTH, withoutEnlargement: true })
    .toBuffer();

  const meta = await sharp(widthClamped).metadata();
  const width = meta.width ?? MAX_WIDTH;
  const height = meta.height ?? 0;

  // Short page → one tile, encode and return.
  if (height <= MAX_HEIGHT) {
    const single = await sharp(widthClamped)
      .jpeg({ quality: JPEG_QUALITY })
      .toBuffer();
    return [single];
  }

  // Tall page → slice. Each tile starts `TILE_HEIGHT_PX - TILE_OVERLAP_PX`
  // below the previous tile's top.
  const stride = TILE_HEIGHT_PX - TILE_OVERLAP_PX;
  const tiles: Buffer[] = [];

  for (let i = 0; i < MAX_TILES; i++) {
    const top = i * stride;
    if (top >= height) break;
    const remaining = height - top;
    const tileHeight = Math.min(TILE_HEIGHT_PX, remaining);
    const tile = await sharp(widthClamped)
      .extract({ left: 0, top, width, height: tileHeight })
      .jpeg({ quality: JPEG_QUALITY })
      .toBuffer();
    tiles.push(tile);
    if (top + tileHeight >= height) break;
  }

  return tiles;
}
