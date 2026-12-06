import { AGENT_HEADER_NAME, AGENT_HEADER_VALUE } from './agent-identity.js';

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

export const NO_COOKIE_SCRIPT = `
  Object.defineProperty(Document.prototype, 'cookie', {
    configurable: true,
    get: function () { return ''; },
    set: function () {},
  });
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
  continue(): Promise<void>;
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

export interface StrictContext {
  route(url: string, handler: (route: StrictRoute) => Promise<void> | void): Promise<void>;
  clearCookies(): Promise<void>;
}

export type HopKind = 'navigation' | 'subresource';

export interface StrictGuardOptions {
  /** Add `X-Testa-Agent` to same-site requests. */
  readonly identify: boolean;
  /**
   * Return true to block a URL. Called for the request itself and for every
   * redirect hop. `navigation` = main-frame navigation; `subresource` covers
   * everything else, including iframes (which may load off-site).
   */
  readonly isBlocked: (url: string, kind: HopKind) => boolean;
  /**
   * A main-frame navigation was blocked. `navigation`: the request itself
   * (JS, link or meta refresh); `redirect`: a hop of an allowed request.
   * Blocked subresources and iframes are aborted silently.
   */
  readonly onBlocked?: (url: string, via: 'navigation' | 'redirect') => void;
  /**
   * A main-frame navigation ended in a redirect. The navigation is aborted
   * (fulfilling it would leave the page on the requested URL, so relative
   * assets would resolve against the wrong base) and the vetted final URL is
   * reported; the caller opens it with a fresh `goto`.
   */
  readonly onRedirect?: (finalUrl: string) => void;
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

function withoutSetCookie(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() !== 'set-cookie') out[name] = value;
  }
  return out;
}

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
 * response fulfilled; a redirected main-frame navigation is aborted and the
 * final URL handed to `onRedirect`, so the page's base URL is the final one.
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

  async function handle(route: StrictRoute): Promise<void> {
    const request = route.request();
    const method = request.method().toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      await route.abort('blockedbyclient');
      return;
    }
    const isNav = request.isNavigationRequest();
    const mainFrame = isNav && request.frame().parentFrame() === null;
    const kind: HopKind = mainFrame ? 'navigation' : 'subresource';

    if (options.isBlocked(request.url(), kind)) {
      if (mainFrame) options.onBlocked?.(request.url(), 'navigation');
      await route.abort('blockedbyclient');
      return;
    }

    // Third-party requests carry no agent header and never touch the site's
    // cookies, so they need no atomic clear/fetch/clear window: let the
    // browser send them directly instead of queueing them behind the site's
    // own requests. Their redirect hops are not vetted (main-frame
    // navigations are never third-party here: those are blocked above).
    if (!siteHost(request.url())) {
      await route.continue();
      return;
    }

    const baseHeaders = await request.allHeaders();
    let current = request.url();
    const visited = new Set<string>([current]);
    for (let hop = 0; hop <= MAX_HOPS; hop++) {
      // clear -> fetch -> clear must be atomic: a parallel fetch's Set-Cookie
      // would otherwise sit in the jar while this one is sent.
      const response = await serialized(async () => {
        await context.clearCookies();
        const res = await route.fetch({
          url: current,
          timeout: fetchTimeout,
          maxRedirects: 0,
          headers: outgoingHeaders(baseHeaders, options.identify, siteHost(current)),
        });
        // `route.fetch` stores Set-Cookie in the context jar; never keep it.
        await context.clearCookies();
        return res;
      });
      const location = response.headers().location;
      if (response.status() >= 300 && response.status() < 400 && location) {
        const target = new URL(location, current).toString();
        if (options.isBlocked(target, kind)) {
          if (mainFrame) options.onBlocked?.(target, 'redirect');
          await route.abort('blockedbyclient');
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
      if (mainFrame && current !== request.url() && options.onRedirect) {
        options.onRedirect(current);
        await route.abort('aborted');
        return;
      }
      await route.fulfill({ response, headers: withoutSetCookie(response.headers()) });
      return;
    }
    await route.abort('failed');
  }
}
