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

const UNLOAD_SCRIPT = `
const hit = (tag) => {
  try { navigator.sendBeacon('/u-beacon-' + tag, 'x'); } catch (e) {}
  try { new Image().src = '/u-img-' + tag; } catch (e) {}
  try { fetch('/u-keepalive-' + tag, { keepalive: true }); } catch (e) {}
};
window.addEventListener('pagehide', () => hit('pagehide'));
window.addEventListener('unload', () => hit('unload'));
window.addEventListener('beforeunload', () => hit('beforeunload'));
document.addEventListener('visibilitychange', () => hit('visibility'));
window.onpagehide = () => hit('onpagehide');
window.onunload = () => hit('onunload');
`;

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
attempt(() => fetchLater('/fl-inventory', { activateAfter: 0 }));
</script>
<script>${UNLOAD_SCRIPT}</script></body></html>`;

beforeAll(async () => {
  site = await startFixtureSite((req, res) => {
    const url = req.url ?? '/';
    res.setHeader('set-cookie', 'srv=1; Path=/');
    if (url === '/rules.json') {
      res.setHeader('content-type', 'application/speculationrules+json');
      res.end(
        JSON.stringify({
          prefetch: [
            {
              source: 'list',
              urls: ['/spec-header', '/account/spec-header'],
              eagerness: 'immediate',
            },
          ],
        }),
      );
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
    const small = (head: string, body = '') =>
      `<html><head><title>t</title>${head}</head><body><h1>t</h1><p>text</p>${body}</body></html>`;
    if (url === '/t-spec-static') {
      res.end(
        small(
          '<script type="speculationrules">{"prefetch":[{"source":"document","where":{"href_matches":"/*"},"eagerness":"immediate"},{"source":"list","urls":["/spec-static-list"],"eagerness":"immediate"}]}</script>',
          '<a href="/account/linked">x</a>',
        ),
      );
      return;
    }
    if (url === '/t-spec-js') {
      res.end(
        small(
          '',
          `<script>const s=document.createElement('script');s.type='speculationrules';s.textContent=JSON.stringify({prefetch:[{source:'list',urls:['/spec-js-list','/account/spec-js'],eagerness:'immediate'}]});document.head.append(s);</script>`,
        ),
      );
      return;
    }
    if (url === '/t-spec-header') {
      res.setHeader('speculation-rules', '"/rules.json"');
      res.end(small('', '<a href="/account/hdr">x</a>'));
      return;
    }
    if (url === '/t-ws') {
      res.end(
        small(
          '',
          "<script>cookieStore.set('cs','1').then(()=>new WebSocket('ws://'+location.host+'/account/ws')).catch(()=>{});new WebSocket('ws://'+location.host+'/ws-plain');</script>",
        ),
      );
      return;
    }
    if (url === '/t-unload') {
      res.end(
        `<html><head><title>t</title></head><body onpagehide="new Image().src='/u-inline'" onunload="new Image().src='/u-inline-unload'"><h1>t</h1><p>text</p><script>${UNLOAD_SCRIPT}</script></body></html>`,
      );
      return;
    }
    if (url === '/t-fetchlater') {
      res.end(
        small(
          '',
          "<script>try{fetchLater('/fl-zero',{activateAfter:0})}catch(e){};try{fetchLater('/account/fl-account')}catch(e){}</script>",
        ),
      );
      return;
    }
    if (url === '/t-shared') {
      res.end(small('', "<script>try{new SharedWorker('/shared.js')}catch(e){}</script>"));
      return;
    }
    if (url === '/t-link-header') {
      res.setHeader(
        'link',
        '</lh-prefetch>; rel=prefetch, </lh-prerender>; rel=prerender, </lh-preload>; rel=preload; as=fetch, </lh-style.css>; rel=stylesheet',
      );
      res.end(small(''));
      return;
    }
    if (url === '/inventory') {
      res.setHeader('speculation-rules', '"/rules.json"');
      res.setHeader(
        'link',
        '</link-header-prefetch>; rel=prefetch, </style-ok.css>; rel=stylesheet',
      );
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

const settle = () => new Promise((r) => setTimeout(r, 1500));

async function crawlOne(path: string, id: string) {
  const snap = await crawlPages(site.origin, [path], `${runId}-${id}`);
  await settle();
  await removeRun(`${runId}-${id}`);
  return snap;
}

describe('individual channels', () => {
  it.each([
    ['static speculation rules', '/t-spec-static', ['/spec-static-list', '/account/linked']],
    ['JS-added speculation rules', '/t-spec-js', ['/spec-js-list', '/account/spec-js']],
    ['Speculation-Rules header', '/t-spec-header', ['/rules.json', '/account/hdr', '/spec-header']],
  ])(
    '%s trigger no prefetch',
    async (_name, path, forbidden, ctx) => {
      if (!canLaunch) ctx.skip();
      const before = site.seen.length;
      const snap = await crawlOne(path, path.slice(3));
      expect(snap.pages).toHaveLength(1);
      const hits = site.seen.slice(before).filter((s) => s.server === 'main');
      for (const f of forbidden)
        expect(
          hits.map((h) => h.url),
          f,
        ).not.toContain(f);
      for (const h of hits) expect(h.headers['cookie'], `cookie on ${h.url}`).toBeUndefined();
    },
    120_000,
  );

  it('a WebSocket never reaches the site, with or without cookieStore', async (ctx) => {
    if (!canLaunch) ctx.skip();
    const before = site.seen.length;
    const snap = await crawlOne('/t-ws', 'ws');
    expect(snap.pages).toHaveLength(1);
    const hits = site.seen.slice(before).filter((s) => s.server === 'main');
    expect(hits.filter((h) => h.method === 'WS')).toEqual([]);
    expect(hits.map((h) => h.url)).not.toContain('/account/ws');
  }, 120_000);

  it('a SharedWorker is not started (its requests are unrouted and unidentified)', async (ctx) => {
    if (!canLaunch) ctx.skip();
    const before = site.seen.length;
    const snap = await crawlOne('/t-shared', 'shared');
    expect(snap.pages).toHaveLength(1);
    const urls = site.seen
      .slice(before)
      .filter((s) => s.server === 'main')
      .map((h) => h.url);
    expect(urls).not.toContain('/shared.js');
    expect(urls).not.toContain('/from-worker');
  }, 120_000);

  it('Link prefetch/prerender/preload response headers are stripped', async (ctx) => {
    if (!canLaunch) ctx.skip();
    const before = site.seen.length;
    const snap = await crawlOne('/t-link-header', 'linkhdr');
    expect(snap.pages).toHaveLength(1);
    const urls = site.seen
      .slice(before)
      .filter((s) => s.server === 'main')
      .map((h) => h.url);
    for (const u of ['/lh-prefetch', '/lh-prerender', '/lh-preload']) {
      expect(urls, u).not.toContain(u);
    }
  }, 120_000);
});

describe('requests at unload time and fetchLater', () => {
  it('pagehide, unload and visibilitychange handlers never get to send anything', async (ctx) => {
    if (!canLaunch) ctx.skip();
    const before = site.seen.length;
    const snap = await crawlOne('/t-unload', 'unload');
    expect(snap.pages).toHaveLength(1);
    const urls = site.seen
      .slice(before)
      .filter((s) => s.server === 'main')
      .map((h) => h.url);
    expect(urls.filter((u) => u.startsWith('/u-'))).toEqual([]);
  }, 120_000);

  it('fetchLater is not available, so a deferred request is never sent', async (ctx) => {
    if (!canLaunch) ctx.skip();
    const before = site.seen.length;
    const snap = await crawlOne('/t-fetchlater', 'fetchlater');
    expect(snap.pages).toHaveLength(1);
    const urls = site.seen
      .slice(before)
      .filter((s) => s.server === 'main')
      .map((h) => h.url);
    expect(urls.filter((u) => u.startsWith('/fl-') || u.includes('fl-account'))).toEqual([]);
  }, 120_000);
});
