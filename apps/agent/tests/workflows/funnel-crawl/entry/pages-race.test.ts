/**
 * The cookie jar must stay empty for requests the guard fetches itself
 * (`route.fetch` keeps its own jar): same-site requests are serialised around
 * an atomic clear/fetch/clear, and the jar is cleared after third-party fetches.
 * Both tests fail if the corresponding guard code is removed.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type FixtureSite,
  type Handler,
  crawlPages,
  launchAllowingLoopback,
  removeRun,
  requireChromium,
  startFixtureSite,
} from './fixture-site.js';

const runId = `b2-race-${process.pid}-${Date.now()}`;
const RACE_IMAGES = 300;
const TP_IMAGES = 8;
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);
let site: FixtureSite;
let canLaunch = false;

beforeAll(async () => {
  const offHandler: Handler = (_req, res) => {
    res.setHeader('set-cookie', 'tp=1; Path=/');
    res.setHeader('content-type', 'image/png');
    res.end(PNG);
  };
  site = await startFixtureSite((req, res, s) => {
    const url = req.url ?? '/';
    res.setHeader('set-cookie', `r${Math.random().toString(16).slice(2, 8)}=1; Path=/`);
    if (url.endsWith('.png')) {
      res.setHeader('content-type', 'image/png');
      res.end(PNG);
      return;
    }
    res.setHeader('content-type', 'text/html');
    if (url === '/race') {
      const imgs = Array.from(
        { length: RACE_IMAGES },
        (_, i) => `<img width="1" height="1" src="/race/${i}.png">`,
      ).join('');
      res.end(`<html><head><title>R</title></head><body><h1>R</h1><p>t</p>${imgs}</body></html>`);
      return;
    }
    // Third-party images loaded one after another, so each request sees
    // whatever the previous response left in the jar (no same-site fetch in
    // between to clear it).
    res.end(
      `<html><head><title>T</title></head><body><h1>T</h1><p>t</p><script>
        let i = 0;
        const next = () => { if (i >= ${TP_IMAGES}) return; const im = new Image(); im.onload = im.onerror = next; im.src = '${s.offOrigin}/tp/' + (i++) + '.png'; };
        next();
      </script></body></html>`,
    );
  }, offHandler);
  canLaunch = await requireChromium();
});

afterAll(async () => {
  await site.close();
  await removeRun(runId);
});

describe('cookie-free fetches under parallel load', () => {
  it('300 parallel same-site images, each response setting a cookie: none sent with a cookie', async (ctx) => {
    if (!canLaunch) ctx.skip();
    const snap = await crawlPages(site.origin, ['/race'], `${runId}-race`);
    expect(snap.pages).toHaveLength(1);
    const main = site.seen.filter((s) => s.server === 'main' && s.url.startsWith('/race/'));
    expect(main.length).toBeGreaterThan(RACE_IMAGES / 2);
    expect(main.filter((s) => s.headers['cookie'] !== undefined).map((s) => s.url)).toEqual([]);
    expect(main.filter((s) => s.headers['x-testa-agent'] !== '1').map((s) => s.url)).toEqual([]);
    await removeRun(`${runId}-race`);
  }, 120_000);

  it('sequential third-party requests never carry the previous response cookie', async (ctx) => {
    if (!canLaunch) ctx.skip();
    const snap = await crawlPages(
      site.origin,
      ['/third-party'],
      `${runId}-tp`,
      undefined,
      undefined,
      launchAllowingLoopback,
    );
    expect(snap.pages).toHaveLength(1);
    const off = site.seen.filter((s) => s.server === 'off');
    expect(off.length).toBeGreaterThanOrEqual(TP_IMAGES);
    expect(off.filter((s) => s.headers['cookie'] !== undefined).map((s) => s.url)).toEqual([]);
    await removeRun(`${runId}-tp`);
  }, 120_000);
});
