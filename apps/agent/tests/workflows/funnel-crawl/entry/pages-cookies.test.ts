/**
 * `pages` mode must keep the cookie jar empty: the site sets cookies by
 * `Set-Cookie` (document, subresource, fetch, redirect) and by `document.cookie`,
 * then loads subresources, calls `fetch` and navigates by JS. The server must
 * never see a Cookie header. Real Chromium, local fixture server.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type FixtureSite,
  canLaunchChromium,
  crawlPages,
  removeRun,
  startFixtureSite,
} from './fixture-site.js';

const runId = `b2-cookies-${process.pid}-${Date.now()}`;
let site: FixtureSite;
let canLaunch = false;

beforeAll(async () => {
  site = await startFixtureSite((req, res) => {
    const url = req.url ?? '/';
    if (url === '/setc') {
      res.writeHead(302, { location: '/after', 'set-cookie': 'redir=1; Path=/' });
      res.end();
      return;
    }
    res.setHeader('set-cookie', `sess${url.replace(/\W/g, '')}=abc; Path=/`);
    res.setHeader('content-type', 'text/html');
    if (url === '/home') {
      res.end(
        `<title>h</title><h1>Home</h1><img src="/img-a"><script>
          document.cookie='js=1;path=/';
          fetch('/api/x');
          fetch('/api/y', {credentials:'include'});
          setTimeout(()=>{ location.href='/jsnav'; }, 400);
        </script>`,
      );
      return;
    }
    res.end(`<title>${url}</title><h1>${url}</h1><p>body text</p>`);
  });
  canLaunch = await canLaunchChromium();
});

afterAll(async () => {
  await site.close();
  await removeRun(runId);
});

describe('pages mode keeps the cookie jar empty', () => {
  it('server never sees a Cookie header (subresource, fetch, JS nav, post-302)', async (ctx) => {
    if (!canLaunch) ctx.skip();
    await crawlPages(site.origin, ['/home', '/setc'], runId);
    const paths = site.seen.map((s) => s.url);
    // The requests we care about really happened
    for (const p of ['/home', '/img-a', '/api/x', '/api/y', '/jsnav', '/setc', '/after']) {
      expect(paths, `server saw ${p}`).toContain(p);
    }
    const withCookie = site.seen.filter((s) => s.headers.cookie !== undefined);
    expect(withCookie.map((s) => [s.url, s.headers.cookie])).toEqual([]);
  }, 120_000);
});
