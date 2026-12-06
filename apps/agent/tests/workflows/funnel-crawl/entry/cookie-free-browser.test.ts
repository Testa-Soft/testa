/**
 * Each browser-level layer on its own, with no request guard in the way:
 *   - the cookie pref: a fresh context from the launcher receives Set-Cookie
 *     (on a page, an image, a script-set cookie) and still stores and sends
 *     nothing, on every channel including a WebSocket handshake;
 *   - the init script: the unload-time and deferred senders are gone.
 * Without these, the guard and the browser pref mask each other.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { launchCookieFreeBrowser } from '../../../../src/workflows/funnel-crawl/entry/cookie-free-browser.js';
import { NO_COOKIE_SCRIPT } from '../../../../src/workflows/funnel-crawl/entry/strict-guard.js';
import { type FixtureSite, requireChromium, startFixtureSite } from './fixture-site.js';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);
let site: FixtureSite;
let canLaunch = false;

beforeAll(async () => {
  site = await startFixtureSite((req, res) => {
    const url = req.url ?? '/';
    res.setHeader('set-cookie', 'srv=1; Path=/');
    if (url.endsWith('.png')) {
      res.setHeader('content-type', 'image/png');
      res.end(PNG);
      return;
    }
    res.setHeader('content-type', 'text/html');
    if (url === '/inline-attr') {
      res.end(
        '<html><body onpagehide="1" onunload="1"><h1>t</h1><div onvisibilitychange="1"></div></body></html>',
      );
      return;
    }
    res.end('<html><head><title>t</title></head><body><h1>t</h1></body></html>');
  });
  canLaunch = await requireChromium();
});

afterAll(async () => {
  await site.close();
});

describe('cookie-free launcher: the browser pref alone', () => {
  it('stores no cookie and sends none, on a page, an image, fetch and a WebSocket', async (ctx) => {
    if (!canLaunch) ctx.skip();
    const browser = await launchCookieFreeBrowser();
    try {
      const context = await browser.newContext();
      const page = await context.newPage();
      await page.goto(`${site.origin}/set`);
      await page.evaluate(async () => {
        document.cookie = 'js=1';
        await fetch('/next-fetch');
        await new Promise<void>((resolve) => {
          const img = new Image();
          img.onload = () => resolve();
          img.onerror = () => resolve();
          img.src = '/next.png';
        });
        await new Promise<void>((resolve) => {
          const ws = new WebSocket(`ws://${location.host}/next-ws`);
          ws.onopen = () => resolve();
          ws.onerror = () => resolve();
          ws.onclose = () => resolve();
        });
      });
      await page.goto(`${site.origin}/second-page`);
      expect(await page.evaluate(() => document.cookie)).toBe('');
      expect(await context.cookies()).toEqual([]);
      const seen = site.seen.filter((s) => s.url !== '/set');
      expect(seen.map((s) => s.url)).toEqual(
        expect.arrayContaining(['/next-fetch', '/next.png', '/next-ws', '/second-page']),
      );
      for (const s of seen) {
        expect(s.headers['cookie'], `cookie on ${s.method} ${s.url}`).toBeUndefined();
      }
      await context.close();
    } finally {
      await browser.close();
    }
  }, 120_000);
});

describe('init script: unload-time and deferred senders', () => {
  it('removes sendBeacon, fetchLater, SharedWorker, cookieStore and unload listeners', async (ctx) => {
    if (!canLaunch) ctx.skip();
    const browser = await launchCookieFreeBrowser();
    try {
      const context = await browser.newContext();
      const page = await context.newPage();
      await page.addInitScript(NO_COOKIE_SCRIPT);
      await page.goto(`${site.origin}/script-check`);
      const state = await page.evaluate(() => {
        let fired = 0;
        window.addEventListener('pagehide', () => {
          fired += 1;
        });
        window.onunload = () => {
          fired += 1;
        };
        const w = window as unknown as Record<string, unknown>;
        return {
          beacon: navigator.sendBeacon('/u-beacon', 'x'),
          fetchLater: typeof w['fetchLater'],
          sharedWorker: typeof w['SharedWorker'],
          cookieStore: typeof w['cookieStore'],
          onunload: window.onunload,
          fired,
        };
      });
      await page.goto(`${site.origin}/inline-attr`);
      const attrs = await page.evaluate(() =>
        ['onpagehide', 'onunload'].map((a) => document.body.getAttribute(a)),
      );
      expect(attrs).toEqual([null, null]);
      expect(state).toEqual({
        beacon: false,
        fetchLater: 'undefined',
        sharedWorker: 'undefined',
        cookieStore: 'undefined',
        onunload: null,
        fired: 0,
      });
      await context.close();
    } finally {
      await browser.close();
    }
  }, 120_000);
});
