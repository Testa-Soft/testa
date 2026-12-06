/**
 * `crawl()` in discover mode: wiring only. The heuristic loop is mocked (it is
 * covered by its own tests and the regression harness); we check that the entry
 * point hands it the same inputs the lead audit used before, fires the session
 * hook, applies the agent identity and returns a consistent Snapshot.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CrawlSession } from '../../../../src/workflows/funnel-crawl/crawler/crawl-session.js';
import type { RawPageRecord } from '../../../../src/workflows/funnel-crawl/schemas.js';

const mocks = vi.hoisted(() => ({
  runHeuristicCrawl: vi.fn(),
  newContextOptions: [] as unknown[],
  routes: [] as string[],
}));

vi.mock('../../../../src/workflows/funnel-crawl/crawler/heuristic-crawl-loop.js', () => ({
  runHeuristicCrawl: mocks.runHeuristicCrawl,
}));

vi.mock('../../../../src/workflows/funnel-crawl/storage/screenshot-store.js', () => {
  class FakeStore {
    readonly runId: string;
    constructor(runId: string) {
      this.runId = runId;
    }
    async init() {}
    async writeTranscript() {}
  }
  return { ScreenshotStore: FakeStore, SCREENSHOT_ROOT: '/tmp/none' };
});

import { crawl } from '../../../../src/workflows/funnel-crawl/entry/crawl.js';
import { ScreenshotStore } from '../../../../src/workflows/funnel-crawl/storage/screenshot-store.js';

function record(seq: number, url: string): RawPageRecord {
  return {
    seq,
    url,
    title: `Page ${seq}`,
    pageType: 'landing',
    pathString: 'example.com',
    depth: 0,
    isTerminal: seq === 2,
    reasoning: '',
    fullPageScreenshot: `pages/00${seq}-p/full.jpg`,
    fullPageScreenshotAbsolutePath: `/abs/00${seq}.jpg`,
    fullPageSizeBytes: 1,
    sections: [
      {
        seq: 1,
        slug: 'hero',
        label: 'hero',
        tag: 'section',
        headingText: 'Welcome',
        bounds: { x: 0, y: 0, width: 1, height: 1 },
        elementCount: 1,
        screenshotPath: `pages/00${seq}-p/sections/001-hero.jpg`,
        screenshotAbsolutePath: '/abs/s.jpg',
        sizeBytes: 1,
      },
    ],
    actions: [],
    capturedAt: '2026-12-06T00:00:00.000Z',
  };
}

function fakeBrowser() {
  const page = {
    evaluate: vi.fn().mockResolvedValue('Mozilla/5.0 HeadlessChrome/1'),
    addInitScript: vi.fn().mockResolvedValue(undefined),
  };
  const context = {
    newPage: vi.fn().mockResolvedValue(page),
    close: vi.fn().mockResolvedValue(undefined),
    route: vi.fn(async (pattern: string) => {
      mocks.routes.push(pattern);
    }),
  };
  const browser = {
    newContext: vi.fn(async (o: unknown) => {
      mocks.newContextOptions.push(o);
      return context;
    }),
    close: vi.fn().mockResolvedValue(undefined),
  };
  return { browser, context };
}

const logger = { info: () => {}, warning: () => {}, error: () => {} };
const claude = {} as never;
const subject = { kind: 'lead', id: 'aud_1' } as const;

describe('crawl(): discover mode', () => {
  beforeEach(() => {
    mocks.runHeuristicCrawl.mockReset();
    mocks.newContextOptions.length = 0;
    mocks.routes.length = 0;
  });

  it('runs the heuristic loop with the audit settings and returns a Snapshot', async () => {
    const { browser, context } = fakeBrowser();
    const hooked: RawPageRecord[] = [];
    mocks.runHeuristicCrawl.mockImplementation(
      async (_url: string, o: { session: CrawlSession }) => {
        o.session.addPage(record(1, 'https://example.com/'));
        o.session.addPage(record(2, 'https://example.com/checkout'));
      },
    );
    const store = new ScreenshotStore('run-1');

    const snapshot = await crawl(
      { url: 'https://example.com/', mode: 'discover', devices: ['desktop'], subject },
      {
        logger,
        claude,
        store,
        viewport: { width: 1280, height: 900 },
        maxPages: 50,
        sessionOptions: { onPageCaptured: (p) => void hooked.push(p) },
        discover: {
          waitAfterClick: 1000,
          maxIterations: 80,
          maxDurationMs: 600_000,
          enoughPages: 12,
        },
        launchBrowser: async () => browser as never,
      },
    );

    // Loop got exactly the audit's inputs
    expect(mocks.runHeuristicCrawl).toHaveBeenCalledOnce();
    const [url, loopOpts] = mocks.runHeuristicCrawl.mock.calls[0] as [
      string,
      Record<string, unknown>,
    ];
    expect(url).toBe('https://example.com/');
    expect(loopOpts).toMatchObject({
      store,
      claude,
      config: { waitAfterClick: 1000, viewportWidth: 1280, viewportHeight: 900 },
      maxIterations: 80,
      maxDurationMs: 600_000,
      enoughPages: 12,
    });

    // Session hook (the audit's per-page analysis) fired
    expect(hooked.map((p) => p.seq)).toEqual([1, 2]);

    // Snapshot
    expect(snapshot.mode).toBe('discover');
    expect(snapshot.subject).toEqual(subject);
    expect(snapshot.rawPages.map((p) => p.seq)).toEqual([1, 2]);
    expect(snapshot.pages.map((p) => [p.seq, p.page_type, p.is_terminal])).toEqual([
      [1, 'landing', false],
      [2, 'landing', true],
    ]);
    expect(snapshot.pages[0]?.screenshots).toEqual({
      full: 'run-1/pages/001-p/full.jpg',
      sections: ['run-1/pages/001-p/sections/001-hero.jpg'],
    });
    expect(snapshot.pages[0]?.digest.source).toBe('record');
    expect(snapshot.refused).toEqual([]);

    // Identity + lifecycle
    // Audit-style call (no `identify`): browser default UA, no header route.
    expect((mocks.newContextOptions.at(-1) as { userAgent?: string }).userAgent).toBeUndefined();
    expect(mocks.routes).toEqual([]);
    expect(context.close).toHaveBeenCalled();
    expect(browser.close).toHaveBeenCalled();
  });

  it('explicit identify:false also leaves the browser identity untouched', async () => {
    const { browser } = fakeBrowser();
    mocks.runHeuristicCrawl.mockResolvedValue(undefined);
    await crawl(
      { url: 'https://example.com/', mode: 'discover', devices: ['desktop'], subject },
      {
        logger,
        claude,
        runId: 'run-2',
        identify: false,
        launchBrowser: async () => browser as never,
      },
    );
    expect((mocks.newContextOptions.at(-1) as { userAgent?: string }).userAgent).toBeUndefined();
    expect(mocks.routes).toEqual([]);
  });

  it('identify:true opts a discover crawl in to the agent identity', async () => {
    const { browser } = fakeBrowser();
    mocks.runHeuristicCrawl.mockResolvedValue(undefined);
    await crawl(
      { url: 'https://example.com/', mode: 'discover', devices: ['desktop'], subject },
      {
        logger,
        claude,
        runId: 'run-5',
        identify: true,
        launchBrowser: async () => browser as never,
      },
    );
    expect((mocks.newContextOptions.at(-1) as { userAgent: string }).userAgent).toBe(
      'Mozilla/5.0 HeadlessChrome/1 TestaAgent/1.0',
    );
    expect(mocks.routes).toEqual(['**/*']);
  });

  it('the lead audit call site never passes identify', async () => {
    const { promises: fsp } = await import('node:fs');
    const src = await fsp.readFile('src/cro/orchestrator.ts', 'utf8');
    const call = src.slice(src.indexOf('await crawl('), src.indexOf('await crawl(') + 1200);
    expect(call).toContain("mode: 'discover'");
    expect(call).not.toMatch(/identify/);
  });

  it('closes the browser even when the loop throws', async () => {
    const { browser } = fakeBrowser();
    mocks.runHeuristicCrawl.mockRejectedValue(new Error('boom'));
    await expect(
      crawl(
        { url: 'https://example.com/', mode: 'discover', devices: ['desktop'], subject },
        { logger, claude, runId: 'run-3', launchBrowser: async () => browser as never },
      ),
    ).rejects.toThrow('boom');
    expect(browser.close).toHaveBeenCalled();
  });

  it('crawls each device into its own run directory', async () => {
    const { browser } = fakeBrowser();
    mocks.runHeuristicCrawl.mockImplementation(async (_u: string, o: { session: CrawlSession }) => {
      o.session.addPage(record(1, 'https://example.com/'));
    });
    const snapshot = await crawl(
      {
        url: 'https://example.com/',
        mode: 'discover',
        devices: ['desktop', 'mobile'],
        subject,
      },
      { logger, claude, runId: 'run-4', launchBrowser: async () => browser as never },
    );
    expect(snapshot.pages.map((p) => [p.device, p.run_id])).toEqual([
      ['desktop', 'run-4'],
      ['mobile', 'run-4-mobile'],
    ]);
  });
});
