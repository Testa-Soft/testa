import type { Browser, BrowserContextOptions } from 'playwright';
import { extractPageSnapshot, waitForSettle } from '../browser/page-utils.js';
import { capturePage } from '../crawler/capture-page.js';
import type { CrawlSession } from '../crawler/crawl-session.js';
import { classifyPage } from '../crawler/page-classifier.js';
import { isSameSite } from '../crawler/url-policy.js';
import type { RawPageRecord } from '../schemas.js';
import type { ScreenshotStore } from '../storage/screenshot-store.js';
import type { CrawlerLogger } from '../types.js';
import { sameSite } from './agent-identity.js';
import { type FailedUrl, type PageDigest, type RefusedUrl, digestFromText } from './snapshot.js';
import { NO_COOKIE_SCRIPT, type StrictContext, installStrictGuard } from './strict-guard.js';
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
}

export interface VisitPagesResult {
  readonly records: readonly RawPageRecord[];
  readonly digests: ReadonlyMap<number, PageDigest>;
  readonly refused: readonly RefusedUrl[];
  readonly failed: readonly FailedUrl[];
}

/**
 * Open exactly the given URLs, one fresh browser context each (so no cookie
 * from one page reaches the next), GET only, no clicking, no form filling, no
 * popup dismissal. After navigation the final URL is re-checked: a redirect to
 * an auth/account page or off-site is refused and not captured.
 */
export async function visitPages(args: VisitPagesArgs): Promise<VisitPagesResult> {
  const records: RawPageRecord[] = [];
  const digests = new Map<number, PageDigest>();
  const refused: RefusedUrl[] = [];
  const failed: FailedUrl[] = [];

  for (const url of args.urls) {
    const context = await args.browser.newContext({
      ...args.contextOptions,
      acceptDownloads: false,
      serviceWorkers: 'block',
    });
    let blockedUrl: string | undefined;
    try {
      const siteHost = new URL(url).hostname;
      await installStrictGuard(context as unknown as StrictContext, (u) => sameSite(u, siteHost), {
        identify: args.identify,
        blockNavigation: (target) => !isAllowedHop(target, url),
        onBlocked: (target) => {
          blockedUrl = target;
        },
      });
      const page = await context.newPage();
      await page.addInitScript(ESBUILD_POLYFILL);
      await page.addInitScript(NO_SUBMIT_SCRIPT);
      await page.addInitScript(NO_COOKIE_SCRIPT);
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS });
      await waitForSettle(page).catch(() => {});

      const finalUrl = page.url();
      if (!isSameSite(new URL(finalUrl).hostname, new URL(url).hostname)) {
        refused.push({ url, reasons: ['redirected_off_site'] });
        continue;
      }
      if (!checkUrlSafety(finalUrl).eligible) {
        refused.push({ url, reasons: ['redirected_to_ineligible'] });
        continue;
      }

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
      if (!result.captured || result.pageSeq === undefined) {
        args.logger.warning(`pages-mode: ${url} not captured (duplicate state or page cap)`);
        continue;
      }
      const record = args.session.getPages().find((p) => p.seq === result.pageSeq);
      if (record) {
        records.push(record);
        digests.set(record.seq, digestFromText(snapshot.bodyText, snapshot.headings));
      }
    } catch (err) {
      if (blockedUrl !== undefined) {
        refused.push({
          url,
          reasons: [
            isOffSite(blockedUrl, url) ? 'redirected_off_site' : 'redirected_to_ineligible',
          ],
        });
        continue;
      }
      const msg = err instanceof Error ? err.message : String(err);
      args.logger.warning(`pages-mode: fetching ${url} failed: ${msg}`);
      failed.push({ url, error: msg });
    } finally {
      await context.close().catch(() => {});
    }
  }

  return { records, digests, refused, failed };
}
