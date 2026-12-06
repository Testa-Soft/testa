import type { Browser, BrowserContextOptions, Frame, Page } from 'playwright';
import { extractPageSnapshot, waitForSettle } from '../browser/page-utils.js';
import { capturePage } from '../crawler/capture-page.js';
import type { CrawlSession } from '../crawler/crawl-session.js';
import { classifyPage } from '../crawler/page-classifier.js';
import { isSameSite } from '../crawler/url-policy.js';
import type { RawPageRecord } from '../schemas.js';
import type { ScreenshotStore } from '../storage/screenshot-store.js';
import type { CrawlerLogger } from '../types.js';
import { sameSite } from './agent-identity.js';
import {
  type BlockedPopup,
  type FailedUrl,
  type FailureReason,
  type PageDigest,
  type RefusedUrl,
  type SkippedUrl,
  digestFromText,
} from './snapshot.js';
import {
  type HopKind,
  NO_COOKIE_SCRIPT,
  type StrictContext,
  installStrictGuard,
} from './strict-guard.js';
import { isAuthSubresource } from './subresource-safety.js';
import { checkUrlSafety } from './url-eligibility.js';

const NAV_TIMEOUT_MS = 30_000;

/** Same esbuild `__name` polyfill the other crawl entry points install. */
const ESBUILD_POLYFILL = `
  if (typeof globalThis.__defProp === 'undefined') {
    globalThis.__defProp = Object.defineProperty;
  }
  if (typeof globalThis.__name === 'undefined') {
    globalThis.__name = function(target, value) {
      return Object.defineProperty(target, 'name', { value: value, configurable: true });
    };
  }
`;

function isOffSite(target: string, origin: string): boolean {
  try {
    return !isSameSite(new URL(target).hostname, new URL(origin).hostname);
  } catch {
    return true;
  }
}

/** A navigation hop is allowed when it stays on the site and is not an auth/account URL. */
function isAllowedHop(target: string, origin: string): boolean {
  return !isOffSite(target, origin) && checkUrlSafety(target).eligible;
}

/**
 * Neutralize form submission in the page itself (the route guard aborts any
 * non-GET request as a backstop, but an aborted submit navigates the page to
 * an error document and loses the capture).
 */
const NO_SUBMIT_SCRIPT = `
  document.addEventListener('submit', function (e) { e.preventDefault(); }, true);
  HTMLFormElement.prototype.submit = function () {};
  HTMLFormElement.prototype.requestSubmit = function () {};
`;

export interface VisitPagesArgs {
  readonly browser: Browser;
  /** Already-eligible URLs, visited in order. */
  readonly urls: readonly string[];
  readonly contextOptions: BrowserContextOptions;
  readonly identify: boolean;
  readonly store: ScreenshotStore;
  readonly session: CrawlSession;
  readonly logger: CrawlerLogger;
  readonly viewport: { readonly width: number; readonly height: number };
  /** Timeout of each fetch made by the request guard. */
  readonly fetchTimeoutMs?: number;
}

export interface VisitPagesResult {
  readonly records: readonly RawPageRecord[];
  readonly digests: ReadonlyMap<number, PageDigest>;
  readonly refused: readonly RefusedUrl[];
  readonly failed: readonly FailedUrl[];
  readonly skipped: readonly SkippedUrl[];
  readonly popups: readonly BlockedPopup[];
  /** Requested URL of each captured page, by `seq` (differs from the record's URL after a redirect). */
  readonly requested: ReadonlyMap<number, string>;
}

const MAX_NAV_REDIRECTS = 10;

class RedirectError extends Error {
  constructor(
    readonly reason: FailureReason,
    message: string,
  ) {
    super(message);
  }
}

/**
 * `page.goto` that follows main-frame redirects by hand: the guard aborts a
 * redirected navigation and reports the vetted final URL, which is opened
 * with a fresh `goto`. Loops and long chains fail.
 */
async function gotoFollowingRedirects(
  page: {
    goto(
      url: string,
      options: { waitUntil: 'domcontentloaded'; timeout: number },
    ): Promise<unknown>;
  },
  url: string,
  takeRedirect: () => string | undefined,
): Promise<void> {
  const seen = new Set<string>();
  let target = url;
  for (let i = 0; i <= MAX_NAV_REDIRECTS; i++) {
    seen.add(target);
    try {
      await page.goto(target, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS });
      return;
    } catch (err) {
      const next = takeRedirect();
      if (next === undefined) throw err;
      if (seen.has(next)) throw new RedirectError('redirect_loop', `redirect loop at ${next}`);
      target = next;
    }
  }
  throw new RedirectError(
    'too_many_redirects',
    `more than ${MAX_NAV_REDIRECTS} redirects from ${url}`,
  );
}

interface Blocked {
  readonly url: string;
  readonly via: 'navigation' | 'redirect';
}

function refusalReason(blocked: Blocked, origin: string): RefusedUrl['reasons'][number] {
  const offSite = isOffSite(blocked.url, origin);
  if (blocked.via === 'redirect') {
    return offSite ? 'redirected_off_site' : 'redirected_to_ineligible';
  }
  return offSite ? 'navigation_off_site' : 'navigation_to_ineligible';
}

/**
 * Main-frame navigations (and each redirect hop) must stay on the site and
 * not be an auth/account URL. Subresources and iframes may be off-site, but a
 * same-site request to an auth/account URL is still blocked.
 */
function isBlockedUrl(target: string, kind: HopKind, origin: string): boolean {
  if (kind === 'navigation') return !isAllowedHop(target, origin);
  // An iframe may load off-site, but a same-site one is a page: strict page rule.
  if (kind === 'subframe') return !isOffSite(target, origin) && !checkUrlSafety(target).eligible;
  return !isOffSite(target, origin) && isAuthSubresource(target);
}

/**
 * Open exactly the given URLs, one fresh browser context each, GET only, no
 * clicking, no form filling, no popup dismissal, an empty cookie jar (see
 * `strict-guard.ts`). Every redirect hop and main-frame navigation is vetted
 * before it is sent; a page whose navigation was blocked is refused, not
 * captured.
 */
export async function visitPages(args: VisitPagesArgs): Promise<VisitPagesResult> {
  const records: RawPageRecord[] = [];
  const digests = new Map<number, PageDigest>();
  const refused: RefusedUrl[] = [];
  const failed: FailedUrl[] = [];
  const skipped: SkippedUrl[] = [];
  const requested = new Map<number, string>();
  const popups: BlockedPopup[] = [];

  for (const url of args.urls) {
    const context = await args.browser.newContext({
      ...args.contextOptions,
      acceptDownloads: false,
      serviceWorkers: 'block',
    });
    let blocked: Blocked | undefined;
    let redirectedTo: string | undefined;
    let closing = false;
    try {
      const siteHost = new URL(url).hostname;
      // Filled once the page exists; only that page's navigations are served.
      const crawled: { page?: Page } = {};
      await installStrictGuard(context as unknown as StrictContext, (u) => sameSite(u, siteHost), {
        identify: args.identify,
        allowFrame: (frame) =>
          crawled.page === undefined || (frame as Frame).page() === crawled.page,
        isBlocked: (target, kind) => isBlockedUrl(target, kind, url),
        onRedirect: (finalUrl) => {
          redirectedTo = finalUrl;
        },
        onBlocked: (target, via) => {
          blocked ??= { url: target, via };
        },
        ...(args.fetchTimeoutMs !== undefined ? { fetchTimeoutMs: args.fetchTimeoutMs } : {}),
        onError: (failedUrl, error) => {
          if (closing) return;
          args.logger.warning(
            `pages-mode: request ${failedUrl} aborted: ${error instanceof Error ? error.message : String(error)}`,
          );
        },
      });
      const page = await context.newPage();
      crawled.page = page;
      // A page this page opens (window.open, target=_blank) is closed at once
      // and recorded, not crawled and not left to run.
      context.on('page', (opened) => {
        if (opened === page) return;
        popups.push({ opener: page.url(), url: opened.url() });
        void opened.close().catch(() => {});
      });
      await page.addInitScript(ESBUILD_POLYFILL);
      await page.addInitScript(NO_SUBMIT_SCRIPT);
      await page.addInitScript(NO_COOKIE_SCRIPT);
      await gotoFollowingRedirects(page, url, () => {
        const next = redirectedTo;
        redirectedTo = undefined;
        return next;
      });
      await waitForSettle(page).catch(() => {});
      if (blocked) {
        refused.push({ url, reasons: [refusalReason(blocked, url)] });
        continue;
      }

      const finalUrl = page.url();
      const snapshot = await extractPageSnapshot(page);
      const classification = classifyPage(snapshot, finalUrl);
      const result = await capturePage({
        page,
        store: args.store,
        session: args.session,
        logger: args.logger,
        config: { viewportWidth: args.viewport.width, viewportHeight: args.viewport.height },
        pageType: classification.pageType,
        isTerminal: false,
        reasoning: `pages-mode fetch of ${url}`,
      });
      // A navigation can be blocked while the screenshot is being taken.
      if (blocked) {
        refused.push({ url, reasons: [refusalReason(blocked, url)] });
        continue;
      }
      if (!result.captured || result.pageSeq === undefined) {
        const reason = result.capReached ? 'page_cap' : 'duplicate_state';
        args.logger.warning(`pages-mode: ${url} not captured (${reason})`);
        skipped.push({ url, reason });
        continue;
      }
      const record = args.session.getPages().find((p) => p.seq === result.pageSeq);
      if (record) {
        records.push(record);
        requested.set(record.seq, url);
        digests.set(record.seq, digestFromText(snapshot.bodyText, snapshot.headings));
      }
    } catch (err) {
      if (blocked) {
        refused.push({ url, reasons: [refusalReason(blocked, url)] });
        continue;
      }
      const msg = err instanceof Error ? err.message : String(err);
      args.logger.warning(`pages-mode: fetching ${url} failed: ${msg}`);
      failed.push({
        url,
        error: msg,
        ...(err instanceof RedirectError ? { reason: err.reason } : {}),
      });
    } finally {
      closing = true;
      // Closing tears routing down before the page's unload handlers run, and
      // inline `onpagehide=` attributes cannot be removed by the init script.
      // Offline first: whatever such a handler sends goes nowhere.
      await context.setOffline(true).catch(() => {});
      // Wait for in-flight route handlers before closing, so a pending fetch
      // cannot reject into the void.
      await context.unrouteAll({ behavior: 'ignoreErrors' }).catch(() => {});
      await context.close().catch(() => {});
    }
  }

  return { records, digests, refused, failed, skipped, popups, requested };
}
