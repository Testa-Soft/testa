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
  /** Start URL: the identity header is only sent to its registrable domain. */
  readonly siteUrl: string;
}

interface RoutableRequest {
  url(): string;
  allHeaders(): Promise<Record<string, string>>;
}
interface RoutableRoute {
  request(): RoutableRequest;
  continue(options?: { headers?: Record<string, string> }): Promise<void>;
}
export interface Routable {
  route(url: string, handler: (route: RoutableRoute) => Promise<void> | void): Promise<void>;
}

export function sameSite(url: string, siteHost: string): boolean {
  try {
    return isSameSite(new URL(url).hostname, siteHost);
  } catch {
    return false;
  }
}

/**
 * Identity-only guard (used when a `discover` crawl opts in): adds the
 * `X-Testa-Agent` header to same-site requests through the route, not through
 * `extraHTTPHeaders`, so third-party CORS preflights are unaffected. Does not
 * alter cookies or navigation.
 */
export async function installRouteGuard(
  context: Routable,
  options: RouteGuardOptions,
): Promise<void> {
  const siteHost = new URL(options.siteUrl).hostname;
  await context.route('**/*', async (route) => {
    const request = route.request();
    if (sameSite(request.url(), siteHost)) {
      const headers = await request.allHeaders();
      await route.continue({ headers: { ...headers, [AGENT_HEADER_NAME]: AGENT_HEADER_VALUE } });
      return;
    }
    await route.continue();
  });
}
