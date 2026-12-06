/**
 * A third-party redirect that bounces back to the site must not skip the
 * guard: the hop is vetted (no auth paths), goes through the cookie-clearing
 * path, carries the agent header and never a Cookie header.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type FixtureSite,
  crawlPages,
  launchAllowingLoopback,
  removeRun,
  requireChromium,
  startFixtureSite,
} from './fixture-site.js';

const runId = `b2-bounce-${process.pid}-${Date.now()}`;
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);
let site: FixtureSite;
let canLaunch = false;

beforeAll(async () => {
  site = await startFixtureSite(
    (req, res, s) => {
      const url = req.url ?? '/';
      res.setHeader('set-cookie', 'back=1; Path=/');
      if (url === '/ok.png' || url === '/logout' || url === '/account/x') {
        res.setHeader('content-type', 'image/png');
        res.end(PNG);
        return;
      }
      const bounce = (to: string) =>
        `<img width="1" height="1" src="${s.offOrigin}/bounce?to=${encodeURIComponent(s.origin + to)}">`;
      res.setHeader('content-type', 'text/html');
      res.end(
        `<html><head><title>B</title></head><body><h1>B</h1><p>text</p>${bounce('/ok.png')}${bounce('/logout')}${bounce('/account/x')}</body></html>`,
      );
    },
    (req, res) => {
      const to = new URL(req.url ?? '/', 'http://x').searchParams.get('to') ?? '/';
      res.writeHead(302, { location: to, 'set-cookie': 'tp=1; Path=/' });
      res.end();
    },
  );
  canLaunch = await requireChromium();
});

afterAll(async () => {
  await site.close();
  await removeRun(runId);
});

describe('third-party bounce back to the site', () => {
  it('is vetted, cookie-free and identified like any same-site request', async (ctx) => {
    if (!canLaunch) ctx.skip();
    const snap = await crawlPages(
      site.origin,
      ['/page'],
      runId,
      undefined,
      undefined,
      launchAllowingLoopback,
    );
    expect(snap.pages).toHaveLength(1);
    const main = site.seen.filter((s) => s.server === 'main');
    const urls = main.map((s) => s.url);
    expect(urls).toContain('/ok.png');
    expect(urls).not.toContain('/logout');
    expect(urls).not.toContain('/account/x');
    for (const s of main) expect(s.headers['cookie'], `cookie on ${s.url}`).toBeUndefined();
    const ok = main.find((s) => s.url === '/ok.png');
    expect(ok?.headers['x-testa-agent']).toBe('1');
  }, 120_000);
});
