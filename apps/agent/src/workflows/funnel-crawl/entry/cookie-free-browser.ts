/**
 * Chromium that refuses to store or send any cookie, for `pages` mode.
 *
 * The request guard (`strict-guard.ts`) keeps the cookie jar empty for the
 * requests Playwright routes, but a context's `route()` does not see every
 * channel (WebSocket handshakes, SharedWorker, speculation-rules prefetch):
 * those reached the client's site with cookies and left Set-Cookie behind in
 * the shared jar. So the primary control is browser-level: the profile's
 * default cookie content setting is "block" (`cookies: 2`), which every
 * request type, worker and prefetch honours, and which off-the-record
 * contexts (`browser.newContext()`) inherit. The jar clearing in the guard
 * stays as defence in depth (`route.fetch` has its own jar on the Playwright
 * side).
 *
 * Needs the full Chromium build (`channel: 'chromium'`): the headless shell
 * ignores profile preferences. `playwright install chromium` installs both.
 * Fails closed: there is no fallback to a browser that would accept cookies.
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { type Browser, chromium } from 'playwright';

/** Profile default content setting value for "block". */
const COOKIES_BLOCKED = 2;
/** `net.network_prediction_options` value for "never predict network actions". */
const NETWORK_PREDICTION_NEVER = 2;

/**
 * `extraDisabledFeatures` is a test seam (for example to let one loopback
 * origin request another). Speculation-rules prefetch is switched off by the
 * profile preference `net.network_prediction_options`; the
 * `--disable-features=SpeculationRules*,Prerender2,PrefetchProxy` flags were
 * tried and do nothing in this Chromium (1217).
 */
export async function launchCookieFreeBrowser(
  extraDisabledFeatures: readonly string[] = [],
): Promise<Browser> {
  const dir = await mkdtemp(path.join(tmpdir(), 'testa-crawl-profile-'));
  try {
    await mkdir(path.join(dir, 'Default'), { recursive: true });
    await writeFile(
      path.join(dir, 'Default', 'Preferences'),
      JSON.stringify({
        profile: { default_content_setting_values: { cookies: COOKIES_BLOCKED } },
        // "Preload pages for faster browsing" off: no prefetch, prerender or preconnect.
        net: { network_prediction_options: NETWORK_PREDICTION_NEVER },
      }),
    );
    const context = await chromium.launchPersistentContext(dir, {
      channel: 'chromium',
      headless: true,
      args: [
        // Chromium's own experiment holdback for <link rel=prerender>
        // (NoStatePrefetch): enabling it turns the feature off. Verified live:
        // without it that request reaches the site unrouted and unidentified.
        '--enable-features=NoStatePrefetchHoldback',
        ...(extraDisabledFeatures.length > 0
          ? [`--disable-features=${extraDisabledFeatures.join(',')}`]
          : []),
      ],
    });
    const browser = context.browser();
    if (!browser) {
      await context.close().catch(() => {});
      throw new Error('cookie-free launch: persistent context has no browser handle');
    }
    browser.on('disconnected', () => {
      void rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(
        () => {},
      );
    });
    return browser;
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}
