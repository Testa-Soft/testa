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
import { readdirSync, rmSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { type Browser, chromium } from 'playwright';

export const PROFILE_DIR_PREFIX = 'testa-crawl-profile-';
/** A profile this old belongs to a crashed run (a crawl lasts minutes). */
export const STALE_PROFILE_AGE_MS = 60 * 60 * 1000;

/** Profile default content setting value for "block". */
const COOKIES_BLOCKED = 2;
/** `net.network_prediction_options` value for "never predict network actions". */
const NETWORK_PREDICTION_NEVER = 2;

/**
 * Remove profile dirs left behind by crashed or killed runs. Best effort:
 * never throws. Returns how many it removed.
 */
export function sweepStaleProfiles(
  root: string = tmpdir(),
  maxAgeMs: number = STALE_PROFILE_AGE_MS,
): number {
  let removed = 0;
  try {
    for (const name of readdirSync(root)) {
      if (!name.startsWith(PROFILE_DIR_PREFIX)) continue;
      const dir = path.join(root, name);
      try {
        if (Date.now() - statSync(dir).mtimeMs <= maxAgeMs) continue;
        rmSync(dir, { recursive: true, force: true });
        removed += 1;
      } catch {
        // Gone already or not ours to remove: leave it.
      }
    }
  } catch {
    // Unreadable root: nothing to sweep.
  }
  return removed;
}

export interface CookieFreeLaunchOptions {
  /** Where profile dirs are created. Test seam; default the OS temp dir. */
  readonly profileRoot?: string;
}

/**
 * `extraDisabledFeatures` is a test seam (for example to let one loopback
 * origin request another). Speculation-rules prefetch is switched off by the
 * profile preference `net.network_prediction_options`; the
 * `--disable-features=SpeculationRules*,Prerender2,PrefetchProxy` flags were
 * tried and do nothing in this Chromium (1217).
 */
export async function launchCookieFreeBrowser(
  extraDisabledFeatures: readonly string[] = [],
  options: CookieFreeLaunchOptions = {},
): Promise<Browser> {
  const profileRoot = options.profileRoot ?? tmpdir();
  sweepStaleProfiles(profileRoot);
  const dir = await mkdtemp(path.join(profileRoot, PROFILE_DIR_PREFIX));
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
    // Synchronous, so the dir is gone when close() resolves and a process
    // that exits right after never leaves it behind.
    browser.on('disconnected', () => {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      } catch {
        // The next launch's sweep removes it.
      }
    });
    // The persistent context opens an about:blank page: close it so no
    // renderer sits idle for the whole crawl. The browser stays up.
    await Promise.all(context.pages().map((p) => p.close().catch(() => {})));
    return browser;
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}
