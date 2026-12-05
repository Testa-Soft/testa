import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import {
  compressForAnalysis,
  compressForAnalysisToTiles,
} from '../../src/cro/shared/image-compress.js';

/** Build a solid-colour PNG buffer at the requested size. */
async function makePng(width: number, height: number): Promise<Buffer> {
  return sharp({
    create: {
      width,
      height,
      channels: 3,
      background: { r: 200, g: 200, b: 200 },
    },
  })
    .png()
    .toBuffer();
}

describe('compressForAnalysis', () => {
  it("clamps both axes under Anthropic's 8000 px ceiling", async () => {
    const big = await makePng(1024, 30_000);
    const out = await compressForAnalysis(big);
    const meta = await sharp(out).metadata();
    expect(meta.width ?? 0).toBeLessThanOrEqual(1024);
    expect(meta.height ?? 0).toBeLessThanOrEqual(7800);
  });

  it('returns JPEG output', async () => {
    const png = await makePng(800, 600);
    const out = await compressForAnalysis(png);
    const meta = await sharp(out).metadata();
    expect(meta.format).toBe('jpeg');
  });
});

describe('compressForAnalysisToTiles', () => {
  it('returns one tile when the page is short', async () => {
    const png = await makePng(1024, 5_000);
    const tiles = await compressForAnalysisToTiles(png);
    expect(tiles).toHaveLength(1);
    const meta = await sharp(tiles[0]!).metadata();
    expect(meta.width).toBe(1024);
    expect(meta.height).toBe(5_000);
    expect(meta.format).toBe('jpeg');
  });

  it('returns one tile at exactly the height ceiling', async () => {
    const png = await makePng(1024, 7_800);
    const tiles = await compressForAnalysisToTiles(png);
    expect(tiles).toHaveLength(1);
    const meta = await sharp(tiles[0]!).metadata();
    expect(meta.height).toBe(7_800);
  });

  it('slices a tall page into multiple tiles with overlap, each within the ceiling', async () => {
    // 20 000 px tall → fits inside MAX_TILES × stride. With stride 7600 and
    // overlap 200, we expect 3 tiles (top at 0, 7600, 15 200 — the last
    // tile is shorter because it's clipped to the bottom).
    const png = await makePng(1024, 20_000);
    const tiles = await compressForAnalysisToTiles(png);
    expect(tiles.length).toBeGreaterThanOrEqual(2);
    expect(tiles.length).toBeLessThanOrEqual(4);
    for (const t of tiles) {
      const meta = await sharp(t).metadata();
      expect(meta.width ?? 0).toBeLessThanOrEqual(1024);
      expect(meta.height ?? 0).toBeLessThanOrEqual(7_800);
      expect(meta.height ?? 0).toBeGreaterThan(0);
    }
  });

  it('never returns more than MAX_TILES (4) even for absurdly tall pages', async () => {
    const png = await makePng(1024, 80_000);
    const tiles = await compressForAnalysisToTiles(png);
    expect(tiles.length).toBeLessThanOrEqual(4);
  });

  it('downsizes wide images to width=1024 before tiling', async () => {
    const png = await makePng(2048, 9_000);
    const tiles = await compressForAnalysisToTiles(png);
    for (const t of tiles) {
      const meta = await sharp(t).metadata();
      expect(meta.width).toBe(1024);
    }
  });
});
