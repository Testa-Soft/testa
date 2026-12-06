/**
 * Same-site sub-frames are pages, not subresources: they get the strict page
 * rule (an iframe on /order/123/confirmation or /reset/<hex> is blocked, also
 * through a redirect), while an off-site iframe still loads. New pages
 * (popups) are closed and recorded.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type FixtureSite,
  crawlPages,
  removeRun,
  requireChromium,
  startFixtureSite,
} from './fixture-site.js';

const runId = `b2-frames-${process.pid}-${Date.now()}`;
const HEX = 'a3f9c0de12b4567890abcdef12345678';
let site: FixtureSite;
let canLaunch = false;

const doc = (title: string, body = '') =>
  `<html><head><title>${title}</title></head><body><h1>${title}</h1><p>text ${title}</p>${body}</body></html>`;

beforeAll(async () => {
  site = await startFixtureSite((req, res, s) => {
    const url = req.url ?? '/';
    res.setHeader('content-type', 'text/html');
    if (url === '/frame-redirect') {
      res.writeHead(302, { location: `/reset/${HEX}` });
      res.end();
      return;
    }
    if (url === '/frames') {
      res.end(
        doc(
          'frames',
          `<iframe src="/order/123/confirmation"></iframe>
           <iframe src="/reset/${HEX}"></iframe>
           <iframe src="/frame-redirect"></iframe>
           <iframe src="/frame-ok"></iframe>
           <iframe src="${s.offOrigin}/widget"></iframe>`,
        ),
      );
      return;
    }
    if (url === '/popups') {
      res.end(
        doc(
          'popups',
          `<script>
            const a = document.createElement('a'); a.href = '/popup-link'; a.target = '_blank';
            document.body.append(a); a.click();
            window.open('/popup-open');
            window.open('/account/popup-account');
          </script>`,
        ),
      );
      return;
    }
    res.end(doc(url));
  });
  canLaunch = await requireChromium();
});

afterAll(async () => {
  await site.close();
  await removeRun(runId);
});

describe('same-site sub-frames use the strict page rule', () => {
  it('blocks confirmation and reset iframes, directly and by redirect; benign and off-site load', async (ctx) => {
    if (!canLaunch) ctx.skip();
    const snap = await crawlPages(site.origin, ['/frames'], `${runId}-f`);
    expect(snap.pages).toHaveLength(1);
    expect(snap.refused).toEqual([]);
    const main = site.seen.filter((s) => s.server === 'main').map((s) => s.url);
    expect(main).not.toContain('/order/123/confirmation');
    expect(main).not.toContain(`/reset/${HEX}`);
    expect(main).toContain('/frame-ok');
    expect(site.seen.filter((s) => s.server === 'off').map((s) => s.url)).toContain('/widget');
    await removeRun(`${runId}-f`);
  }, 120_000);
});

describe('popups', () => {
  it('a new page is closed and recorded; it never loads and the crawl still captures the page', async (ctx) => {
    if (!canLaunch) ctx.skip();
    const warnings: string[] = [];
    const logger = { info: () => {}, warning: (m: string) => warnings.push(m), error: () => {} };
    const before = site.seen.length;
    const snap = await crawlPages(
      site.origin,
      ['/popups'],
      `${runId}-p`,
      undefined,
      undefined,
      undefined,
      logger,
    );
    await new Promise((r) => setTimeout(r, 1000));
    expect(snap.pages).toHaveLength(1);
    expect(snap.refused).toEqual([]);
    expect(snap.blocked_popups.length).toBeGreaterThanOrEqual(1);
    for (const p of snap.blocked_popups) expect(p.opener).toBe(`${site.origin}/popups`);
    const urls = site.seen
      .slice(before)
      .filter((s) => s.server === 'main')
      .map((s) => s.url);
    for (const u of ['/popup-link', '/popup-open', '/account/popup-account']) {
      expect(urls, u).not.toContain(u);
    }
    expect(warnings.filter((w) => w.includes('aborted'))).toEqual([]);
    await removeRun(`${runId}-p`);
  }, 120_000);
});
