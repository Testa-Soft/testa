import { AGENT_HEADER_NAME, AGENT_HEADER_VALUE } from './agent-identity.js';
import { sanitizedResponseHeaders } from './response-headers.js';

/**
 * Strict request guard for `pages` mode (client crawls).
 *
 * Why it fetches every request itself: removing the `Cookie` header in
 * `route.continue` does nothing, because Chromium re-adds cookies from the
 * context's jar. So the jar is kept empty instead:
 *   - every response is fulfilled with `Set-Cookie` removed (all resource
 *     types, all hops);
 *   - `document.cookie` is a no-op (see `NO_COOKIE_SCRIPT`);
 *   - the context's cookies are cleared before each request, so nothing that
 *     slipped in is ever sent.
 */

/**
 * Init script: cookies and the side channels that bypass request routing.
 * `document.cookie` is a no-op, `cookieStore` is gone (it sets cookies that a
 * WebSocket handshake would carry), and `SharedWorker` is gone (its requests
 * are not routed, so they carry neither the agent UA nor the agent header).
 * Unload-time senders are gone too: pagehide/unload/beforeunload/
 * visibilitychange listeners are dropped and `sendBeacon` returns false,
 * because closing the context tears routing down before those handlers run;
 * `fetchLater` is removed because its requests are not routed.
 */
export const NO_COOKIE_SCRIPT = `
  Object.defineProperty(Document.prototype, 'cookie', {
    configurable: true,
    get: function () { return ''; },
    set: function () {},
  });
  try { Object.defineProperty(window, 'cookieStore', { value: undefined, configurable: true }); } catch (e) {}
  try { Object.defineProperty(window, 'SharedWorker', { value: undefined, configurable: true }); } catch (e) {}
  try { Object.defineProperty(window, 'fetchLater', { value: undefined, configurable: true }); } catch (e) {}
  try { navigator.sendBeacon = function () { return false; }; } catch (e) {}
  (function () {
    var gone = { pagehide: 1, unload: 1, beforeunload: 1, visibilitychange: 1, freeze: 1, pageswap: 1 };
    var add = EventTarget.prototype.addEventListener;
    EventTarget.prototype.addEventListener = function (type) {
      if (gone[String(type)]) return;
      return add.apply(this, arguments);
    };
    // Inline attributes (<body onpagehide="...">) set the handler without
    // going through the setters above: strip them as the parser adds them.
    var attrs = Object.keys(gone).map(function (t) { return 'on' + t; });
    var strip = function (el) {
      if (!el || el.nodeType !== 1) return;
      attrs.forEach(function (a) { if (el.hasAttribute(a)) el.removeAttribute(a); });
      if (el.querySelectorAll) {
        el.querySelectorAll(attrs.map(function (a) { return '[' + a + ']'; }).join(',')).forEach(strip);
      }
    };
    try {
      new MutationObserver(function (records) {
        records.forEach(function (r) {
          if (r.type === 'attributes') strip(r.target);
          else r.addedNodes.forEach(strip);
        });
      }).observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: attrs });
    } catch (e) {}
    Object.keys(gone).forEach(function (t) {
      var d = { configurable: true, get: function () { return null; }, set: function () {} };
      try { Object.defineProperty(window, 'on' + t, d); } catch (e) {}
      try { Object.defineProperty(Document.prototype, 'on' + t, d); } catch (e) {}
    });
  })();
`;

export interface StrictRequest {
  url(): string;
  method(): string;
  isNavigationRequest(): boolean;
  frame(): { parentFrame(): unknown };
  allHeaders(): Promise<Record<string, string>>;
}

export interface StrictResponse {
  status(): number;
  headers(): Record<string, string>;
}

export interface StrictRoute {
  request(): StrictRequest;
  abort(errorCode?: string): Promise<void>;
  fetch(options: {
    url?: string;
    timeout?: number;
    maxRedirects: number;
    headers?: Record<string, string>;
  }): Promise<StrictResponse>;
  fulfill(options: {
    response: StrictResponse;
    headers?: Record<string, string>;
  }): Promise<void>;
}

export interface StrictWebSocketRoute {
  url(): string;
  close(options?: { code?: number; reason?: string }): Promise<void>;
}

export interface StrictContext {
  route(url: string, handler: (route: StrictRoute) => Promise<void> | void): Promise<void>;
  routeWebSocket(
    url: RegExp,
    handler: (ws: StrictWebSocketRoute) => Promise<void> | void,
  ): Promise<void>;
  clearCookies(): Promise<void>;
}

/**
 * `navigation` = main-frame navigation; `subframe` = an iframe's navigation
 * (may go off-site, but a same-site one is a page and gets the page rule);
 * `subresource` = everything else.
 */
export type HopKind = 'navigation' | 'subframe' | 'subresource';

export interface StrictGuardOptions {
  /** Add `X-Testa-Agent` to same-site requests. */
  readonly identify: boolean;
  /**
   * Return true to block a URL. Called for the request itself and for every
   * redirect hop, with the {@link HopKind} of the original request.
   */
  readonly isBlocked: (url: string, kind: HopKind) => boolean;
  /**
   * A main-frame navigation was blocked. `navigation`: the request itself
   * (JS, link or meta refresh); `redirect`: a hop of an allowed request.
   * Blocked subresources and iframes are aborted silently.
   */
  readonly onBlocked?: (url: string, via: 'navigation' | 'redirect') => void;
  /**
   * A main-frame navigation answered with a redirect. The navigation is
   * aborted (fulfilling the final response would leave the page on the
   * requested URL, so relative assets would resolve against the wrong base)
   * and the vetted `Location` target is reported; the caller opens it with a
   * fresh `goto`, which comes back through this guard for the next hop.
   */
  readonly onRedirect?: (finalUrl: string) => void;
  /** A WebSocket was refused (sockets are never opened in pages mode). */
  readonly onSocketBlocked?: (url: string) => void;
  /**
   * Which frames may make requests. A request from any other frame (a popup's
   * page) is aborted, deliberately and quietly. Default: all frames.
   */
  readonly allowFrame?: (frame: unknown) => boolean;
  /** Per `route.fetch` timeout. Default {@link DEFAULT_FETCH_TIMEOUT_MS}. */
  readonly fetchTimeoutMs?: number;
  /**
   * A route handler failed (fetch timeout, network error, context closed).
   * The request is aborted; the error never escapes the handler.
   */
  readonly onError?: (url: string, error: unknown) => void;
}

export const DEFAULT_FETCH_TIMEOUT_MS = 10_000;

const MAX_HOPS = 10;

function outgoingHeaders(
  all: Record<string, string>,
  identify: boolean,
  sameSite: boolean,
): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(all)) {
    const lower = name.toLowerCase();
    // Cookie: never sent. Host: must match each hop's own URL.
    if (lower !== 'cookie' && lower !== 'host') headers[name] = value;
  }
  if (identify && sameSite) headers[AGENT_HEADER_NAME] = AGENT_HEADER_VALUE;
  return headers;
}

/**
 * Chromium follows redirects of an intercepted request itself, without
 * calling the handler again, so each hop is followed here by hand
 * (`maxRedirects: 0`) and vetted. A subresource gets the final non-3xx
 * response fulfilled; a redirected main-frame navigation is aborted after its
 * first vetted hop and that target handed to `onRedirect`, so the page's base
 * URL is the final one and no URL is fetched twice.
 */
export async function installStrictGuard(
  context: StrictContext,
  siteHost: (url: string) => boolean,
  options: StrictGuardOptions,
): Promise<void> {
  let tail: Promise<unknown> = Promise.resolve();
  const serialized = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = tail.then(fn, fn);
    tail = run.catch(() => {});
    return run;
  };
  const fetchTimeout = options.fetchTimeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  // WebSocket handshakes are not seen by `route()`: refuse every socket.
  await context.routeWebSocket(/.*/, async (ws) => {
    options.onSocketBlocked?.(ws.url());
    await ws.close({ code: 1008, reason: 'blocked' }).catch(() => {});
  });
  await context.route('**/*', async (route) => {
    try {
      await handle(route);
    } catch (error) {
      // A pending or queued fetch rejects once the context closes; an
      // uncaught rejection here would exit the whole process.
      options.onError?.(route.request().url(), error);
      await route.abort('failed').catch(() => {});
    }
  });

  /**
   * Fetch one hop. Same-site hops run in the queue: clear -> fetch -> clear
   * must be atomic, a parallel fetch's Set-Cookie would otherwise sit in the
   * jar while this one is sent. Third-party hops (including a bounce back to
   * the site, which is re-classified per hop) skip the queue so they stay
   * parallel; the jar is cleared after them, and they only ever see cookies
   * their own host set earlier in this page visit.
   */
  function fetchHop(
    route: StrictRoute,
    url: string,
    baseHeaders: Record<string, string>,
  ): Promise<StrictResponse> {
    const sameSiteHop = siteHost(url);
    const run = async (): Promise<StrictResponse> => {
      const res = await route.fetch({
        url,
        timeout: fetchTimeout,
        maxRedirects: 0,
        headers: outgoingHeaders(baseHeaders, options.identify, sameSiteHop),
      });
      // `route.fetch` stores Set-Cookie in the context jar; never keep it.
      await context.clearCookies();
      return res;
    };
    if (!sameSiteHop) return run();
    return serialized(async () => {
      await context.clearCookies();
      return run();
    });
  }

  async function handle(route: StrictRoute): Promise<void> {
    const request = route.request();
    const method = request.method().toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      await route.abort('blockedbyclient');
      return;
    }
    const isNav = request.isNavigationRequest();
    // A navigation whose frame does not exist yet is the first request of a
    // new page (popup, target=_blank): not ours to load. Abort it on purpose,
    // not through the error path.
    let frame: { parentFrame(): unknown } | undefined;
    if (isNav) {
      try {
        frame = request.frame();
      } catch {
        await route.abort('blockedbyclient');
        return;
      }
      if (options.allowFrame && !options.allowFrame(frame)) {
        await route.abort('blockedbyclient');
        return;
      }
    }
    const mainFrame = frame !== undefined && frame.parentFrame() === null;
    const kind: HopKind = mainFrame ? 'navigation' : isNav ? 'subframe' : 'subresource';

    if (options.isBlocked(request.url(), kind)) {
      if (mainFrame) options.onBlocked?.(request.url(), 'navigation');
      await route.abort('blockedbyclient');
      return;
    }

    const baseHeaders = await request.allHeaders();
    let current = request.url();
    const visited = new Set<string>([current]);
    for (let hop = 0; hop <= MAX_HOPS; hop++) {
      const response = await fetchHop(route, current, baseHeaders);
      const location = response.headers().location;
      if (response.status() >= 300 && response.status() < 400 && location) {
        const target = new URL(location, current).toString();
        if (options.isBlocked(target, kind)) {
          if (mainFrame) options.onBlocked?.(target, 'redirect');
          await route.abort('blockedbyclient');
          return;
        }
        if (mainFrame && options.onRedirect) {
          // Hand the vetted target to the caller's `goto` instead of
          // following it here: the final URL is then fetched exactly once.
          options.onRedirect(target);
          await route.abort('aborted');
          return;
        }
        if (visited.has(target)) {
          await route.abort('failed');
          return;
        }
        visited.add(target);
        current = target;
        continue;
      }
      await route.fulfill({ response, headers: sanitizedResponseHeaders(response.headers()) });
      return;
    }
    await route.abort('failed');
  }
}
