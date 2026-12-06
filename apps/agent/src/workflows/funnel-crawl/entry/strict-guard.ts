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

export interface StrictGuardOptions {
  /** Add `X-Testa-Agent` to same-site requests. */
  readonly identify: boolean;
  /** Top-level navigation hops for which this returns true are aborted. */
  readonly blockNavigation?: (url: string) => boolean;
  readonly onBlocked?: (url: string) => void;
}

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
    if (name.toLowerCase() !== 'cookie') headers[name] = value;
  }
  if (identify && sameSite) headers[AGENT_HEADER_NAME] = AGENT_HEADER_VALUE;
  return headers;
}

export async function installStrictGuard(
  context: StrictContext,
  siteHost: (url: string) => boolean,
  options: StrictGuardOptions,
): Promise<void> {
  await context.route('**/*', async (route) => {
    const request = route.request();
    const method = request.method().toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      await route.abort('blockedbyclient');
      return;
    }
    if (
      options.blockNavigation &&
      request.isNavigationRequest() &&
      options.blockNavigation(request.url())
    ) {
      options.onBlocked?.(request.url());
      await route.abort('blockedbyclient');
      return;
    }
    await context.clearCookies();
    const response = await route.fetch({
      maxRedirects: 0,
      headers: outgoingHeaders(
        await request.allHeaders(),
        options.identify,
        siteHost(request.url()),
      ),
    });
    // `route.fetch` stores any Set-Cookie in the context jar, and the browser
    // would send it on the next (unintercepted) redirect hop: clear it again.
    await context.clearCookies();
    const location = response.headers().location;
    if (
      options.blockNavigation &&
      request.isNavigationRequest() &&
      response.status() >= 300 &&
      response.status() < 400 &&
      location
    ) {
      const target = new URL(location, request.url()).toString();
      if (options.blockNavigation(target)) {
        options.onBlocked?.(target);
        await route.abort('blockedbyclient');
        return;
      }
    }
    await route.fulfill({ response, headers: withoutSetCookie(response.headers()) });
  });
}
