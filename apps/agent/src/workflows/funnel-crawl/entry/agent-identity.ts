import type { Browser, BrowserContextOptions } from 'playwright';
import { isSameSite } from '../crawler/url-policy.js';

/**
 * How Testa's own crawler identifies itself (PRD 008 §8). The edge bot filter
 * drops the UA token, so these visits never count as traffic or exposures.
 */
export const AGENT_UA_SUFFIX = 'TestaAgent/1.0';
export const AGENT_HEADER_NAME = 'X-Testa-Agent';
export const AGENT_HEADER_VALUE = '1';

/** Fallback when the browser's own UA cannot be read. */
const FALLBACK_BASE_UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

export function withAgentUserAgent(baseUserAgent: string): string {
  return baseUserAgent.includes(AGENT_UA_SUFFIX)
    ? baseUserAgent
    : `${baseUserAgent} ${AGENT_UA_SUFFIX}`;
}

/** Read the browser's default UA through a throwaway context. */
export async function readDefaultUserAgent(browser: Browser): Promise<string> {
  try {
    const ctx = await browser.newContext();
    try {
      const page = await ctx.newPage();
      const ua = await page.evaluate(() => navigator.userAgent);
      return typeof ua === 'string' && ua.length > 0 ? ua : FALLBACK_BASE_UA;
    } finally {
      await ctx.close().catch(() => {});
    }
  } catch {
    return FALLBACK_BASE_UA;
  }
}

/**
 * Add the agent UA suffix to context options. Mobile presets already carry a
 * UA; otherwise the browser's default is used as the base.
 */
export async function withAgentContextOptions(
  browser: Browser,
  options: BrowserContextOptions,
): Promise<BrowserContextOptions> {
  const base = options.userAgent ?? (await readDefaultUserAgent(browser));
  return { ...options, userAgent: withAgentUserAgent(base) };
}

export interface RouteGuardOptions {
  /** Add the identity header to same-site requests. */
  readonly identify: boolean;
  /** Abort every request that is not GET/HEAD (no form submission). */
  readonly getOnly: boolean;
  /** Start URL: the identity header is only sent to its registrable domain. */
  readonly siteUrl: string;
  /**
   * Abort a top-level navigation (including each redirect hop) when this
   * returns true, so a redirect to a login page is never even fetched.
   */
  /** Remove the Cookie header from every request. */
  readonly stripCookies?: boolean;
  readonly blockNavigation?: (url: string) => boolean;
  readonly onBlocked?: (url: string) => void;
}

interface RoutableRequest {
  url(): string;
  method(): string;
  isNavigationRequest?(): boolean;
  allHeaders(): Promise<Record<string, string>>;
}
interface RoutableResponse {
  status(): number;
  headers(): Record<string, string>;
}
interface RoutableRoute {
  request(): RoutableRequest;
  fetch(options: {
    maxRedirects: number;
    headers?: Record<string, string>;
  }): Promise<RoutableResponse>;
  fulfill(options: { response: RoutableResponse }): Promise<void>;
  abort(errorCode?: string): Promise<void>;
  continue(options?: { headers?: Record<string, string> }): Promise<void>;
}
export interface Routable {
  route(url: string, handler: (route: RoutableRoute) => Promise<void> | void): Promise<void>;
}

function sameSite(url: string, siteHost: string): boolean {
  try {
    return isSameSite(new URL(url).hostname, siteHost);
  } catch {
    return false;
  }
}

async function outgoingHeaders(
  request: RoutableRequest,
  options: RouteGuardOptions,
  siteHost: string,
): Promise<Record<string, string>> {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(await request.allHeaders())) {
    if (options.stripCookies && name.toLowerCase() === 'cookie') continue;
    headers[name] = value;
  }
  if (options.identify && sameSite(request.url(), siteHost)) {
    headers[AGENT_HEADER_NAME] = AGENT_HEADER_VALUE;
  }
  return headers;
}

/**
 * Install request interception on a context. The identity header is added
 * through the route (not `extraHTTPHeaders`) and only to same-site requests,
 * so third-party CORS preflights are unaffected.
 */
export async function installRouteGuard(
  context: Routable,
  options: RouteGuardOptions,
): Promise<void> {
  if (!options.identify && !options.getOnly && !options.blockNavigation && !options.stripCookies) {
    return;
  }
  const siteHost = new URL(options.siteUrl).hostname;
  await context.route('**/*', async (route) => {
    const request = route.request();
    const method = request.method().toUpperCase();
    if (options.getOnly && method !== 'GET' && method !== 'HEAD') {
      await route.abort('blockedbyclient');
      return;
    }
    if (options.blockNavigation && request.isNavigationRequest?.() === true) {
      if (options.blockNavigation(request.url())) {
        options.onBlocked?.(request.url());
        await route.abort('blockedbyclient');
        return;
      }
      // Chromium follows redirects of an intercepted request without calling
      // this handler again, so fetch without following and vet each hop here.
      const response = await route.fetch({
        maxRedirects: 0,
        headers: await outgoingHeaders(request, options, siteHost),
      });
      const location = response.headers()['location'];
      if (response.status() >= 300 && response.status() < 400 && location) {
        const target = new URL(location, request.url()).toString();
        if (options.blockNavigation(target)) {
          options.onBlocked?.(target);
          await route.abort('blockedbyclient');
          return;
        }
      }
      await route.fulfill({ response });
      return;
    }
    if (options.identify || options.stripCookies) {
      await route.continue({ headers: await outgoingHeaders(request, options, siteHost) });
      return;
    }
    await route.continue();
  });
}
