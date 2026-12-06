/**
 * `pages` mode must vet every redirect hop and every main-frame navigation,
 * and the ineligible request must never reach the server. Real Chromium,
 * local fixture server (127.0.0.1 is the site, localhost is "off-site").
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type FixtureSite,
  crawlPages,
  removeRun,
  requireChromium,
  startFixtureSite,
} from './fixture-site.js';

const runId = `b2-redirects-${process.pid}-${Date.now()}`;
let site: FixtureSite;
let canLaunch = false;
const rHits = new Map<string, number>();

const page = (title: string, extra = '') =>
  `<html><head><title>${title}</title></head><body><h1>${title}</h1><p>text ${title}</p>${extra}</body></html>`;

beforeAll(async () => {
  site = await startFixtureSite((req, res, s) => {
    const url = req.url ?? '/';
    const redirect = (to: string) => {
      res.writeHead(302, { location: to });
      res.end();
    };
    if (url === '/hop1') return redirect('/hop2');
    if (url === '/hop2') return redirect('/account/settings');
    if (url === '/ok1') return redirect('/ok2');
    if (url === '/ok2') return redirect('/final-page');
    if (url === '/leave') return redirect(`${s.offOrigin}/landing`);
    if (url === '/shop') {
      res.writeHead(301, { location: '/shop/' });
      res.end();
      return;
    }
    if (url === '/en') return redirect('/en/shop/');
    if (url === '/start') return redirect('/r/1');
    if (url.startsWith('/r/')) {
      // First hit answers, every later hit redirects on: a second fetch of the
      // same URL (the old "fetch the final URL, then goto it again") shows up.
      const hits = (rHits.get(url) ?? 0) + 1;
      rHits.set(url, hits);
      if (hits > 1) return redirect(`/r/${Number(url.slice(3)) + 1}`);
      res.setHeader('content-type', 'text/html');
      res.end(page(url));
      return;
    }
    if (url === '/self') {
      res.writeHead(302, { location: '/self', 'set-cookie': 'n=1; Path=/' });
      res.end();
      return;
    }
    if (url.startsWith('/chain/')) return redirect(`/chain/${Number(url.slice(7)) + 1}`);
    if (url === '/img-loop-a') return redirect('/img-loop-b');
    if (url === '/img-loop-b') return redirect('/img-loop-a');
    if (url === '/with-img-loop') {
      res.setHeader('content-type', 'text/html');
      res.end(page('with-img-loop', '<img src="/img-loop-a">'));
      return;
    }
    if (url === '/loop-a') return redirect('/loop-b');
    if (url === '/loop-b') return redirect('/loop-a');
    if (url.endsWith('/style.css')) {
      res.setHeader('content-type', 'text/css');
      res.end('h1{color:blue}');
      return;
    }
    if (url === '/shop/' || url === '/en/shop/') {
      res.setHeader('content-type', 'text/html');
      res.end(page(url, '<link rel="stylesheet" href="style.css">'));
      return;
    }
    res.setHeader('content-type', 'text/html');
    if (url === '/js-block') {
      res.end(page('js-block', '<script>setTimeout(()=>{location.href="/login"},50)</script>'));
      return;
    }
    if (url === '/js-off') {
      res.end(
        page('js-off', `<script>setTimeout(()=>{location.href="${s.offOrigin}/x"},50)</script>`),
      );
      return;
    }
    if (url === '/frames') {
      res.end(page('frames', `<iframe src="${s.offOrigin}/frame"></iframe>`));
      return;
    }
    res.end(page(url));
  });
  canLaunch = await requireChromium();
});

afterAll(async () => {
  await site.close();
  await removeRun(runId);
});

const paths = () => site.seen.map((s) => `${s.server}:${s.url}`);
const refusedReasons = (snap: Awaited<ReturnType<typeof crawlPages>>, p: string) =>
  snap.refused.find((r) => r.url === `${site.origin}${p}`)?.reasons;

describe('pages mode vets every hop and navigation', () => {
  it('a two-hop redirect to /account never reaches the server', async (ctx) => {
    if (!canLaunch) ctx.skip();
    const snap = await crawlPages(site.origin, ['/hop1'], `${runId}-a`);
    expect(paths()).toContain('main:/hop1');
    expect(paths()).not.toContain('main:/account/settings');
    expect(snap.pages).toEqual([]);
    expect(refusedReasons(snap, '/hop1')).toEqual(['redirected_to_ineligible']);
    await removeRun(`${runId}-a`);
  }, 120_000);

  it('an off-site redirect is refused and never fetched', async (ctx) => {
    if (!canLaunch) ctx.skip();
    const snap = await crawlPages(site.origin, ['/leave'], `${runId}-b`);
    expect(paths()).not.toContain('off:/landing');
    expect(refusedReasons(snap, '/leave')).toEqual(['redirected_off_site']);
    await removeRun(`${runId}-b`);
  }, 120_000);

  it('a multi-hop redirect to an eligible page is followed and captured', async (ctx) => {
    if (!canLaunch) ctx.skip();
    const snap = await crawlPages(site.origin, ['/ok1'], `${runId}-c`);
    expect(snap.refused).toEqual([]);
    expect(snap.pages).toHaveLength(1);
    expect(snap.pages[0]?.title).toBe('/final-page');
    await removeRun(`${runId}-c`);
  }, 120_000);

  it('a JS navigation to an ineligible URL is blocked and labelled as a navigation', async (ctx) => {
    if (!canLaunch) ctx.skip();
    const snap = await crawlPages(site.origin, ['/js-block'], `${runId}-d`);
    expect(paths()).not.toContain('main:/login');
    expect(snap.pages).toEqual([]);
    expect(refusedReasons(snap, '/js-block')).toEqual(['navigation_to_ineligible']);
    await removeRun(`${runId}-d`);
  }, 120_000);

  it('a JS navigation off-site is blocked and labelled off-site', async (ctx) => {
    if (!canLaunch) ctx.skip();
    const snap = await crawlPages(site.origin, ['/js-off'], `${runId}-e`);
    expect(paths()).not.toContain('off:/x');
    expect(refusedReasons(snap, '/js-off')).toEqual(['navigation_off_site']);
    await removeRun(`${runId}-e`);
  }, 120_000);

  it('an off-site iframe loads and does not refuse the page', async (ctx) => {
    if (!canLaunch) ctx.skip();
    const snap = await crawlPages(site.origin, ['/frames'], `${runId}-f`);
    expect(snap.refused).toEqual([]);
    expect(snap.pages.map((p) => p.title)).toEqual(['frames']);
    await removeRun(`${runId}-f`);
  }, 120_000);

  it('pages dropped for the page cap are reported in skipped[], not refused', async (ctx) => {
    if (!canLaunch) ctx.skip();
    const snap = await crawlPages(site.origin, ['/one', '/two'], `${runId}-g`, 1);
    expect(snap.pages.map((p) => p.title)).toEqual(['/one']);
    expect(snap.skipped).toEqual([{ url: `${site.origin}/two`, reason: 'page_cap' }]);
    expect(snap.refused).toEqual([]);
    await removeRun(`${runId}-g`);
  }, 120_000);

  it.each([
    ['/shop', '/shop/'],
    ['/en', '/en/shop/'],
  ])(
    'redirect %s -> %s: relative assets resolve against the final URL',
    async (from, to, ctx) => {
      if (!canLaunch) ctx.skip();
      const id = `${runId}-r${from.replace('/', '')}`;
      const snap = await crawlPages(site.origin, [from], id);
      expect(snap.refused).toEqual([]);
      expect(snap.pages).toHaveLength(1);
      expect(snap.pages[0]?.url).toBe(`${site.origin}${to}`);
      expect(snap.pages[0]?.requested_url).toBe(`${site.origin}${from}`);
      expect(paths()).toContain(`main:${to}style.css`);
      expect(paths()).not.toContain('main:/style.css');
      await removeRun(id);
    },
    120_000,
  );

  it('a redirect loop fails the page instead of hanging', async (ctx) => {
    if (!canLaunch) ctx.skip();
    const snap = await crawlPages(site.origin, ['/loop-a'], `${runId}-loop`);
    expect(snap.pages).toEqual([]);
    expect(snap.failed.map((f) => f.url)).toEqual([`${site.origin}/loop-a`]);
    expect(snap.failed[0]?.reason).toBe('redirect_loop');
    await removeRun(`${runId}-loop`);
  }, 120_000);

  it('the final URL of a redirect is fetched once, not once by the guard and once by goto', async (ctx) => {
    if (!canLaunch) ctx.skip();
    const snap = await crawlPages(site.origin, ['/start'], `${runId}-once`);
    expect(snap.pages.map((p) => p.url)).toEqual([`${site.origin}/r/1`]);
    expect(snap.pages[0]?.title).toBe('/r/1');
    expect(site.seen.filter((s) => s.url === '/r/1')).toHaveLength(1);
    await removeRun(`${runId}-once`);
  }, 120_000);

  it('a same-URL Set-Cookie redirect loop is reported as redirect_loop', async (ctx) => {
    if (!canLaunch) ctx.skip();
    const snap = await crawlPages(site.origin, ['/self'], `${runId}-self`);
    expect(snap.pages).toEqual([]);
    expect(snap.failed.map((f) => [f.url, f.reason])).toEqual([
      [`${site.origin}/self`, 'redirect_loop'],
    ]);
    await removeRun(`${runId}-self`);
  }, 120_000);

  it('an endless chain of fresh URLs hits the hop limit', async (ctx) => {
    if (!canLaunch) ctx.skip();
    const snap = await crawlPages(site.origin, ['/chain/1'], `${runId}-chain`);
    expect(snap.pages).toEqual([]);
    expect(snap.failed[0]?.reason).toBe('too_many_redirects');
    expect(site.seen.filter((s) => s.url.startsWith('/chain/')).length).toBeLessThanOrEqual(12);
    await removeRun(`${runId}-chain`);
  }, 120_000);

  it('a subresource redirect loop is cut after one pass, and the page still loads', async (ctx) => {
    if (!canLaunch) ctx.skip();
    const snap = await crawlPages(site.origin, ['/with-img-loop'], `${runId}-imgloop`);
    expect(snap.pages).toHaveLength(1);
    const hits = site.seen.filter((s) => s.url.startsWith('/img-loop-')).length;
    // visited-set guard: a, b, then a is recognised. Without it: ~11 hops.
    expect(hits).toBeLessThanOrEqual(3);
    await removeRun(`${runId}-imgloop`);
  }, 120_000);
});
