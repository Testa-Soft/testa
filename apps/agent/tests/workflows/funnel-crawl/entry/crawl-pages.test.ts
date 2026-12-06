/**
 * `crawl()` entry point: input validation (no browser) and a `pages`-mode run
 * against fixture pages served from a local HTTP server with real headless
 * Chromium. No LLM, no network beyond 127.0.0.1. The live part skips itself
 * when Chromium cannot be launched.
 */
import { promises as fs } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { chromium } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CrawlRefusedError, crawl } from '../../../../src/workflows/funnel-crawl/entry/crawl.js';
import type { CrawlInput } from '../../../../src/workflows/funnel-crawl/entry/snapshot.js';
import { SCREENSHOT_ROOT } from '../../../../src/workflows/funnel-crawl/storage/screenshot-store.js';

const logger = { info: () => {}, warning: () => {}, error: () => {} };
const subject = { kind: 'project', id: 'proj_1' } as const;

describe('crawl(): refusals (no browser)', () => {
  const base: CrawlInput = {
    url: 'https://example.com',
    mode: 'pages',
    pages: ['https://example.com/pricing'],
    devices: ['desktop'],
    subject,
  };

  it('pages mode without eligibility options is refused (fail closed)', async () => {
    await expect(crawl(base, { logger, runId: 'x' })).rejects.toBeInstanceOf(CrawlRefusedError);
  });

  it('pages mode without pages is refused', async () => {
    const { pages: _pages, ...noPages } = base;
    await expect(
      crawl(noPages, {
        logger,
        runId: 'x',
        pageEligibility: { distinctVisitors: {}, minDistinctVisitors: 1 },
      }),
    ).rejects.toThrow(/non-empty input.pages/);
  });

  it('discover mode without a Claude client is refused', async () => {
    await expect(crawl({ ...base, mode: 'discover' }, { logger, runId: 'x' })).rejects.toThrow(
      /requires opts.claude/,
    );
  });

  it('needs at least one device', async () => {
    await expect(crawl({ ...base, devices: [] }, { logger, runId: 'x' })).rejects.toThrow(
      /at least one device/,
    );
  });
});

interface Seen {
  readonly method: string;
  readonly url: string;
  readonly headers: http.IncomingHttpHeaders;
}

describe('crawl(): pages mode against fixture pages', () => {
  const seen: Seen[] = [];
  const runId = `b2-pages-${process.pid}-${Date.now()}`;
  let server: http.Server;
  let origin = '';
  let canLaunch = false;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      seen.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers });
      const url = req.url ?? '/';
      if (url === '/go') {
        res.writeHead(302, { location: '/login' });
        res.end();
        return;
      }
      res.setHeader('set-cookie', 'tracker=1; Path=/');
      res.setHeader('content-type', 'text/html');
      if (url === '/') {
        // A page that tries to submit a form on load: the POST must be blocked.
        res.end(
          '<html><head><title>Home</title></head><body><h1>Welcome</h1><p>Hello visitors</p>' +
            '<form method="post" action="/submit"><input name="q"></form>' +
            '<script>setTimeout(()=>document.forms[0].submit(),50)</script></body></html>',
        );
        return;
      }
      res.end(
        `<html><head><title>${url}</title></head><body><h1>Page ${url}</h1><p>Some body text for ${url}</p></body></html>`,
      );
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const b = await chromium.launch({ headless: true });
      await b.close();
      canLaunch = true;
    } catch {
      canLaunch = false;
    }
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await fs.rm(path.join(SCREENSHOT_ROOT, runId), { recursive: true, force: true });
  });

  it('visits only eligible URLs, with identity, no cookies and no POST', async (ctx) => {
    if (!canLaunch) ctx.skip();
    const urls = {
      home: `${origin}/`,
      pricing: `${origin}/pricing`,
      login: `${origin}/login`,
      rare: `${origin}/rare`,
      redirect: `${origin}/go`,
    };
    const snapshot = await crawl(
      {
        url: origin,
        mode: 'pages',
        pages: Object.values(urls),
        devices: ['desktop'],
        subject,
      },
      {
        logger,
        runId,
        pageEligibility: {
          minDistinctVisitors: 50,
          distinctVisitors: {
            [urls.home]: 900,
            [urls.pricing]: 300,
            [urls.login]: 900,
            [urls.rare]: 3,
            [urls.redirect]: 900,
          },
        },
      },
    );

    // Snapshot content
    expect(snapshot.mode).toBe('pages');
    expect(snapshot.subject).toEqual(subject);
    expect(snapshot.pages.map((p) => p.url).sort()).toEqual([urls.home, urls.pricing].sort());
    const pricing = snapshot.pages.find((p) => p.url === urls.pricing);
    expect(pricing?.device).toBe('desktop');
    expect(pricing?.screenshots.full).toBe(
      `${runId}/pages/${String(pricing?.seq).padStart(3, '0')}-pricing/full.jpg`,
    );
    expect(pricing?.digest.source).toBe('dom');
    expect(pricing?.digest.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(pricing?.observations).toEqual([]);
    expect(snapshot.rawPages).toHaveLength(2);

    // Refusals
    const refusedByUrl = Object.fromEntries(snapshot.refused.map((r) => [r.url, r.reasons]));
    expect(refusedByUrl[urls.login]).toEqual(['denylisted_segment']);
    expect(refusedByUrl[urls.rare]).toEqual(['too_few_visitors']);
    expect(refusedByUrl[urls.redirect]).toEqual(['redirected_to_ineligible']);

    // What the server actually saw
    const paths = seen.map((s) => s.url);
    expect(paths).not.toContain('/login');
    expect(paths).not.toContain('/rare');
    expect(paths).toContain('/go');
    expect(seen.every((s) => s.method === 'GET')).toBe(true);
    expect(seen.some((s) => s.url === '/submit')).toBe(false);
    for (const s of seen) {
      expect(s.headers['cookie']).toBeUndefined();
      expect(s.headers['user-agent']).toMatch(/TestaAgent\/1\.0$/);
      expect(s.headers['x-testa-agent']).toBe('1');
    }
  }, 120_000);
});
