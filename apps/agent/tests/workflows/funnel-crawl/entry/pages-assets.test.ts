/**
 * Hashed build assets (Next, webpack, Angular) must load in pages mode: a page
 * captured without its CSS/JS is useless. Subresources only get an
 * auth/account path check, never the token heuristics used for page URLs.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type FixtureSite,
  canLaunchChromium,
  crawlPages,
  removeRun,
  startFixtureSite,
} from './fixture-site.js';

const runId = `b2-assets-${process.pid}-${Date.now()}`;
const ASSETS = [
  '/_next/static/css/6d1b5ab1c1fc4c8a.css',
  '/_next/static/chunks/main-app-b7f8c9a0d1e2f3a4.js',
  '/_next/static/aB3dE5gH7jK9mN2pQ4/_buildManifest.js',
  '/main.3f2a1b4c5d6e7f8a.js',
  '/styles.css?dpl=dpl_8Fk2mQ9xLw3NvTz7RbYc',
];
let site: FixtureSite;
let canLaunch = false;

beforeAll(async () => {
  site = await startFixtureSite((req, res) => {
    const url = req.url ?? '/';
    if (ASSETS.includes(url)) {
      res.setHeader('content-type', url.includes('.css') ? 'text/css' : 'text/javascript');
      res.end(url.includes('.css') ? 'h1{color:red}' : '/* js */');
      return;
    }
    if (url === '/logout' || url.startsWith('/account/')) {
      res.setHeader('content-type', 'image/png');
      res.end('x');
      return;
    }
    res.setHeader('content-type', 'text/html');
    res.end(
      `<html><head><title>Assets</title>${ASSETS.filter((a) => a.includes('.css'))
        .map((a) => `<link rel="stylesheet" href="${a}">`)
        .join('')}
        ${ASSETS.filter((a) => a.includes('.js'))
          .map((a) => `<script src="${a}"></script>`)
          .join('')}
        </head><body><h1>Assets</h1><p>text</p>
        <img src="/account/avatar.png"><img src="/logout"></body></html>`,
    );
  });
  canLaunch = await canLaunchChromium();
});

afterAll(async () => {
  await site.close();
  await removeRun(runId);
});

describe('pages mode loads hashed build assets', () => {
  it('fetches every hashed asset but not same-site auth/account subresources', async (ctx) => {
    if (!canLaunch) ctx.skip();
    const snap = await crawlPages(site.origin, ['/page'], runId);
    expect(snap.pages).toHaveLength(1);
    expect(snap.refused).toEqual([]);
    const paths = site.seen.map((s) => s.url);
    for (const asset of ASSETS) expect(paths, `server saw ${asset}`).toContain(asset);
    expect(paths).not.toContain('/account/avatar.png');
    expect(paths).not.toContain('/logout');
  }, 120_000);
});
