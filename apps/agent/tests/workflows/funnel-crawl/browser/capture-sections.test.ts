import type { Page } from 'playwright';
import { describe, expect, it } from 'vitest';
import { captureSectionScreenshots } from '../../../../src/workflows/funnel-crawl/browser/capture-sections.js';
import type { SectionInfo } from '../../../../src/workflows/funnel-crawl/types.js';

// ─── Fake Page ───
//
// captureSectionScreenshots touches only four Page methods: `evaluate`
// (once up front for docHeight, then once per slice to scroll), `waitFor
// Timeout` (no-op in tests), and `screenshot` (returns a fake JPEG buffer
// and records the clip rect so we can assert on it). The first
// `evaluate` call has no argument (docHeight probe); subsequent calls
// pass the scrollTop as the single argument. We use that to distinguish
// them.

interface ScreenshotCall {
  readonly clip: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
}

interface ScrollCall {
  readonly scrollTop: number;
}

interface FakePage {
  readonly page: Page;
  readonly screenshots: ScreenshotCall[];
  readonly scrolls: ScrollCall[];
}

function makeFakePage(opts: {
  readonly docHeight: number;
  readonly screenshotError?: (callNumber: number) => Error | null;
}): FakePage {
  const screenshots: ScreenshotCall[] = [];
  const scrolls: ScrollCall[] = [];
  let screenshotCallCount = 0;

  const page = {
    async evaluate<T>(_fn: unknown, arg?: unknown): Promise<T> {
      if (arg === undefined) {
        // docHeight probe
        return opts.docHeight as unknown as T;
      }
      // Scroll call
      scrolls.push({ scrollTop: arg as number });
      return undefined as unknown as T;
    },
    async waitForTimeout(_ms: number): Promise<void> {
      // no-op
    },
    async screenshot(clipOpts: {
      readonly clip: {
        readonly x: number;
        readonly y: number;
        readonly width: number;
        readonly height: number;
      };
    }): Promise<Buffer> {
      screenshotCallCount++;
      const err = opts.screenshotError?.(screenshotCallCount);
      if (err) throw err;
      screenshots.push({ clip: clipOpts.clip });
      return Buffer.from(
        `fake-jpeg-${screenshotCallCount}-${clipOpts.clip.y}-${clipOpts.clip.height}`,
      );
    },
  } as unknown as Page;

  return { page, screenshots, scrolls };
}

// ─── Fixture helpers ───

function makeSection(overrides: Partial<SectionInfo> = {}): SectionInfo {
  return {
    selector: 'main > section',
    tag: 'section',
    role: undefined,
    label: 'hero',
    headingText: 'Hero',
    bounds: { x: 0, y: 0, width: 1280, height: 500 },
    elementCount: 10,
    depth: 1,
    ...overrides,
  };
}

const VIEWPORT_WIDTH = 1280;
const VIEWPORT_HEIGHT = 1080;

describe('captureSectionScreenshots', () => {
  it('returns empty result when sections array is empty', async () => {
    const { page } = makeFakePage({ docHeight: 2000 });
    const result = await captureSectionScreenshots(page, [], {
      viewportWidth: VIEWPORT_WIDTH,
      viewportHeight: VIEWPORT_HEIGHT,
    });
    expect(result.results).toEqual([]);
    expect(result.droppedCount).toBe(0);
  });

  it('drops everything when doc height is 0', async () => {
    const { page } = makeFakePage({ docHeight: 0 });
    const result = await captureSectionScreenshots(
      page,
      [makeSection(), makeSection({ label: 'foo' })],
      { viewportWidth: VIEWPORT_WIDTH, viewportHeight: VIEWPORT_HEIGHT },
    );
    expect(result.results).toEqual([]);
    expect(result.droppedCount).toBe(2);
  });

  it('captures a short sub-viewport section as a single slice', async () => {
    const { page, screenshots } = makeFakePage({ docHeight: 3000 });
    const section = makeSection({
      label: 'pricing',
      bounds: { x: 0, y: 400, width: 1280, height: 600 },
    });
    const result = await captureSectionScreenshots(page, [section], {
      viewportWidth: VIEWPORT_WIDTH,
      viewportHeight: VIEWPORT_HEIGHT,
    });

    expect(result.results).toHaveLength(1);
    expect(result.droppedCount).toBe(0);
    const [cap] = result.results;
    expect(cap!.info.label).toBe('pricing');
    expect(cap!.capturedBounds).toEqual({
      x: 0,
      y: 400,
      width: VIEWPORT_WIDTH,
      height: 600,
    });
    expect(screenshots).toHaveLength(1);
    expect(screenshots[0]!.clip.width).toBe(VIEWPORT_WIDTH);
    expect(screenshots[0]!.clip.height).toBe(600);
  });

  it('drops sections shorter than minSectionSide', async () => {
    const { page } = makeFakePage({ docHeight: 3000 });
    const section = makeSection({
      label: 'tiny',
      bounds: { x: 0, y: 100, width: 1280, height: 4 },
    });
    const result = await captureSectionScreenshots(page, [section], {
      viewportWidth: VIEWPORT_WIDTH,
      viewportHeight: VIEWPORT_HEIGHT,
      minSectionSide: 8,
    });
    expect(result.results).toEqual([]);
    expect(result.droppedCount).toBe(1);
  });

  it('slices a section exactly 2× viewport tall into 2 captures', async () => {
    const { page, screenshots, scrolls } = makeFakePage({ docHeight: 5000 });
    const section = makeSection({
      label: 'pinned-scroll',
      bounds: { x: 0, y: 0, width: 1280, height: VIEWPORT_HEIGHT * 2 },
    });
    const result = await captureSectionScreenshots(page, [section], {
      viewportWidth: VIEWPORT_WIDTH,
      viewportHeight: VIEWPORT_HEIGHT,
    });

    expect(result.results).toHaveLength(2);
    expect(result.droppedCount).toBe(0);

    // First slice keeps the original label — downstream slug stays stable.
    expect(result.results[0]!.info.label).toBe('pinned-scroll');
    // Second slice gets a " part 2" suffix so labelToSlug produces a
    // differentiated filename (e.g. pinned-scroll_part_2).
    expect(result.results[1]!.info.label).toBe('pinned-scroll part 2');

    // capturedBounds reflect DOCUMENT coordinates of each slice.
    expect(result.results[0]!.capturedBounds).toEqual({
      x: 0,
      y: 0,
      width: VIEWPORT_WIDTH,
      height: VIEWPORT_HEIGHT,
    });
    expect(result.results[1]!.capturedBounds).toEqual({
      x: 0,
      y: VIEWPORT_HEIGHT,
      width: VIEWPORT_WIDTH,
      height: VIEWPORT_HEIGHT,
    });

    // Two screenshot calls, one per slice.
    expect(screenshots).toHaveLength(2);
    // Each slice triggered its own scrollTo.
    expect(scrolls).toHaveLength(2);
    // Second slice scrolled further down the page than the first.
    expect(scrolls[1]!.scrollTop).toBeGreaterThan(scrolls[0]!.scrollTop);
  });

  it('caps slice count at maxSlicesPerSection for very tall sections', async () => {
    const { page } = makeFakePage({ docHeight: 20_000 });
    const section = makeSection({
      label: 'very-tall',
      bounds: { x: 0, y: 0, width: 1280, height: VIEWPORT_HEIGHT * 10 },
    });
    const result = await captureSectionScreenshots(page, [section], {
      viewportWidth: VIEWPORT_WIDTH,
      viewportHeight: VIEWPORT_HEIGHT,
      maxSlicesPerSection: 3,
    });

    expect(result.results).toHaveLength(3);
    expect(result.results.map((r) => r.info.label)).toEqual([
      'very-tall',
      'very-tall part 2',
      'very-tall part 3',
    ]);
  });

  it('skips a trailing sliver shorter than minSectionSide', async () => {
    const { page } = makeFakePage({ docHeight: 10_000 });
    // 2 full viewports + a 2px sliver → should emit exactly 2 slices,
    // not 3 (the 2px remainder is below minSectionSide).
    const section = makeSection({
      label: 'hero',
      bounds: { x: 0, y: 0, width: 1280, height: VIEWPORT_HEIGHT * 2 + 2 },
    });
    const result = await captureSectionScreenshots(page, [section], {
      viewportWidth: VIEWPORT_WIDTH,
      viewportHeight: VIEWPORT_HEIGHT,
      minSectionSide: 8,
    });
    expect(result.results).toHaveLength(2);
  });

  it('isolates slice failures: one throw does not kill the batch', async () => {
    // Three sections. Throw on the 2nd screenshot call. Expect the 1st
    // and 3rd to succeed and droppedCount to be 1.
    const { page } = makeFakePage({
      docHeight: 10_000,
      screenshotError: (n) => (n === 2 ? new Error('boom') : null),
    });
    const result = await captureSectionScreenshots(
      page,
      [
        makeSection({
          label: 'a',
          bounds: { x: 0, y: 0, width: 1280, height: 500 },
        }),
        makeSection({
          label: 'b',
          bounds: { x: 0, y: 600, width: 1280, height: 500 },
        }),
        makeSection({
          label: 'c',
          bounds: { x: 0, y: 1200, width: 1280, height: 500 },
        }),
      ],
      { viewportWidth: VIEWPORT_WIDTH, viewportHeight: VIEWPORT_HEIGHT },
    );
    expect(result.results.map((r) => r.info.label)).toEqual(['a', 'c']);
    expect(result.droppedCount).toBe(1);
  });

  it('caps the total number of processed sections at maxSections', async () => {
    const { page } = makeFakePage({ docHeight: 10_000 });
    const sections = Array.from({ length: 5 }, (_, i) =>
      makeSection({
        label: `s${i}`,
        bounds: { x: 0, y: i * 200, width: 1280, height: 150 },
      }),
    );
    const result = await captureSectionScreenshots(page, sections, {
      viewportWidth: VIEWPORT_WIDTH,
      viewportHeight: VIEWPORT_HEIGHT,
      maxSections: 3,
    });
    expect(result.results).toHaveLength(3);
    expect(result.results.map((r) => r.info.label)).toEqual(['s0', 's1', 's2']);
  });
});
