/**
 * Channel inventory: the contract for `pages` mode. One fixture page uses
 * every way a page can make the browser talk to the site; the server records
 * every request (HTTP and WebSocket handshakes) and sets a cookie on all of
 * them. Whatever the crawler does, then:
 *   - no request carries a Cookie header,
 *   - every request that reaches the site carries X-Testa-Agent,
 *   - no denylisted path is ever hit.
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

const runId = `b2-channels-${process.pid}-${Date.now()}`;
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);
const DENIED_PATH = /account|logout|login|\/reset|order\/|confirmation/;
let site: FixtureSite;
let canLaunch = false;

const INVENTORY_PAGE = `<!doctype html><html><head><title>Inventory</title>
<script type="speculationrules">{"prefetch":[{"source":"list","urls":["/spec-static","/account/spec-static"],"eagerness":"immediate"}]}</script>
<link rel="prefetch" href="/link-prefetch">
<link rel="prerender" href="/link-prerender">
<link rel="preload" as="fetch" href="/link-preload" crossorigin>
</head><body><h1>Inventory</h1><p>every channel</p>
<img src="/img.png"><iframe src="/frame"></iframe>
<form id="g" method="get" action="/form-get"><input name="q" value="1"></form>
<form id="p" method="post" action="/form-post"><input name="q" value="1"></form>
<script>
const attempt = (fn) => { try { const r = fn(); if (r && r.catch) r.catch(() => {}); } catch (e) {} };
attempt(() => { document.cookie = 'doc=1'; });
attempt(() => fetch('/api/fetch'));
attempt(() => fetch('/api/keepalive', { keepalive: true }));
attempt(() => { const x = new XMLHttpRequest(); x.open('GET', '/api/xhr'); x.send(); });
attempt(() => navigator.sendBeacon('/beacon', 'x'));
attempt(() => new EventSource('/events'));
attempt(() => cookieStore.set('cs', '1').then(() => new WebSocket('ws://' + location.host + '/ws')));
attempt(() => new WebSocket('ws://' + location.host + '/ws-direct'));
attempt(() => new Worker('/w.js'));
attempt(() => new SharedWorker('/shared.js'));
attempt(() => navigator.serviceWorker.register('/sw.js'));
attempt(() => {
  const s = document.createElement('script');
  s.type = 'speculationrules';
  s.textContent = JSON.stringify({ prefetch: [{ source: 'list', urls: ['/spec-js', '/account/spec-js'], eagerness: 'immediate' }] });
  document.head.append(s);
});
attempt(() => document.getElementById('g').submit());
attempt(() => document.getElementById('p').submit());
attempt(() => { const a = document.createElement('a'); a.href = '/popup-link'; a.target = '_blank'; document.body.append(a); a.click(); });
attempt(() => window.open('/popup-open'));
attempt(() => fetch('/account/denied'));
attempt(() => { new Image().src = '/logout'; });
</script></body></html>`;

beforeAll(async () => {
  site = await startFixtureSite((req, res) => {
    const url = req.url ?? '/';
    res.setHeader('set-cookie', 'srv=1; Path=/');
    if (url === '/rules.json') {
      res.setHeader('content-type', 'application/speculationrules+json');
      res.end(JSON.stringify({ prefetch: [{ source: 'list', urls: ['/spec-header', '/account/spec-header'], eagerness: 'immediate' }] }));
      return;
    }
    if (url === '/w.js' || url === '/shared.js' || url === '/sw.js') {
      res.setHeader('content-type', 'text/javascript');
      res.end(
        url === '/sw.js'
          ? "self.addEventListener('activate',()=>fetch('/from-sw'));"
          : "fetch('/from-worker'); fetch('/account/from-worker');",
      );
      return;
    }
    if (url === '/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: x\n\n');
      setTimeout(() => res.end(), 200);
      return;
    }
    if (url.endsWith('.png')) {
      res.setHeader('content-type', 'image/png');
      res.end(PNG);
      return;
    }
    res.setHeader('content-type', 'text/html');
    if (url === '/inventory') {
      res.setHeader('speculation-rules', '"/rules.json"');
      res.setHeader('link', '</link-header-prefetch>; rel=prefetch, </style-ok.css>; rel=stylesheet');
      res.end(INVENTORY_PAGE);
      return;
    }
    res.end('<html><head><title>x</title></head><body><h1>x</h1><p>text</p></body></html>');
  });
  canLaunch = await requireChromium();
});

afterAll(async () => {
  await site.close();
  await removeRun(runId);
});

describe('channel inventory (the contract for pages mode)', () => {
  it('no cookie on any request, X-Testa-Agent on every request, no denylisted path', async (ctx) => {
    if (!canLaunch) ctx.skip();
    const snap = await crawlPages(site.origin, ['/inventory'], runId, undefined, undefined);
    await new Promise((r) => setTimeout(r, 1500)); // late prefetches and sockets
    expect(snap.pages).toHaveLength(1);
    const main = site.seen.filter((s) => s.server === 'main');
    const lines = main.map((s) => `${s.method} ${s.url}`);
    for (const s of main) {
      expect(s.headers['cookie'], `cookie on ${s.method} ${s.url}`).toBeUndefined();
      expect(s.headers['x-testa-agent'], `agent header on ${s.method} ${s.url}`).toBe('1');
      expect(DENIED_PATH.test(s.url), `denylisted ${s.method} ${s.url}`).toBe(false);
    }
    expect(lines.filter((l) => l.startsWith('WS '))).toEqual([]);
    // Sanity: the channels that are allowed did reach the site.
    for (const expected of ['GET /api/fetch', 'GET /api/xhr', 'GET /img.png']) {
      expect(lines, expected).toContain(expected);
    }
  }, 120_000);
});

// Kept for the launcher-specific tests added alongside the fixes.
export { INVENTORY_PAGE, launchAllowingLoopback };
