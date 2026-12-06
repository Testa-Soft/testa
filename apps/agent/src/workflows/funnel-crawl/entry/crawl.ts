import { type Browser, type BrowserContextOptions, chromium } from 'playwright';
import { acquireBrowserSlot } from '../../../ai/browser-gate.js';
import type { ClaudeClient } from '../../../ai/claude-client.js';
import { buildBrowserContextOptions } from '../browser/context-options.js';
import { CrawlSession, type CrawlSessionOptions } from '../crawler/crawl-session.js';
import { runHeuristicCrawl } from '../crawler/heuristic-crawl-loop.js';
import { TranscriptCollector } from '../crawler/transcript.js';
import type { Mode } from '../mode/types.js';
import type { RawPageRecord } from '../schemas.js';
import { ScreenshotStore } from '../storage/screenshot-store.js';
import type { CrawlerLogger } from '../types.js';
import { type Routable, installRouteGuard, withAgentContextOptions } from './agent-identity.js';
import { launchCookieFreeBrowser } from './cookie-free-browser.js';
import {
  type BlockedPopup,
  type CrawlDevice,
  type CrawlInput,
  type FailedUrl,
  type RefusedUrl,
  type SkippedUrl,
  type Snapshot,
  type SnapshotObservation,
  type SnapshotPage,
  digestFromRecord,
  toSnapshotPage,
} from './snapshot.js';
import {
  type EligibilityOptions,
  checkUrlEligibility,
  withVisitorFloor,
} from './url-eligibility.js';
import { visitPages } from './visit-pages.js';

export const DEVICE_VIEWPORTS: Readonly<Record<CrawlDevice, { width: number; height: number }>> = {
  desktop: { width: 1440, height: 1080 },
  mobile: { width: 390, height: 844 },
};

/** Thrown for calls that must be refused outright (bad input, missing guard). */
export class CrawlRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CrawlRefusedError';
  }
}

export interface DiscoverTuning {
  readonly waitAfterClick?: number;
  readonly maxIterations?: number;
  readonly maxDurationMs?: number;
  readonly enoughPages?: number;
  readonly modeOverride?: Mode;
}

export interface CrawlOptions {
  readonly logger: CrawlerLogger;
  /** Required for `discover` mode (LLM fallback inside the heuristic loop). */
  readonly claude?: ClaudeClient;
  /** Store for the first device. Otherwise one is created from `runId`. */
  readonly store?: ScreenshotStore;
  readonly runId?: string;
  /** Viewport override for the first device (the lead audit passes its own). */
  readonly viewport?: { readonly width: number; readonly height: number };
  readonly maxPages?: number;
  /** Hooks on the crawl session (the audit analyses each page as it is captured). */
  readonly sessionOptions?: CrawlSessionOptions;
  readonly discover?: DiscoverTuning;
  /**
   * Required for `pages` mode: distinct-visitor counts and the minimum. Missing
   * means the call is refused (fail closed), never "everything is eligible".
   */
  readonly pageEligibility?: EligibilityOptions;
  /**
   * Send the agent UA suffix and `X-Testa-Agent` header. Default: on for
   * `pages` (client crawls), off for `discover` (the lead audit must not change
   * how third-party sites respond).
   */
  readonly identify?: boolean;
  /** `pages` mode: timeout of each request the guard fetches. Default 10 s. */
  readonly fetchTimeoutMs?: number;
  /** Per-page observations, run after capture. Default: none. */
  readonly observe?: (page: RawPageRecord) => Promise<readonly SnapshotObservation[]>;
  /** Test seam: replace the browser launch. */
  readonly launchBrowser?: () => Promise<Browser>;
}

function deviceStore(opts: CrawlOptions, index: number, device: CrawlDevice): ScreenshotStore {
  if (index === 0 && opts.store) return opts.store;
  const baseRunId = opts.store?.runId ?? opts.runId;
  if (!baseRunId) throw new CrawlRefusedError('crawl() needs opts.store or opts.runId');
  return new ScreenshotStore(index === 0 ? baseRunId : `${baseRunId}-${device}`);
}

function validate(input: CrawlInput, opts: CrawlOptions): void {
  if (input.devices.length === 0) throw new CrawlRefusedError('crawl() needs at least one device');
  if (input.mode === 'discover' && !opts.claude) {
    throw new CrawlRefusedError('discover mode requires opts.claude');
  }
  if (input.mode === 'pages') {
    if (!input.pages || input.pages.length === 0) {
      throw new CrawlRefusedError('pages mode requires a non-empty input.pages');
    }
    if (!opts.pageEligibility) {
      throw new CrawlRefusedError('pages mode requires opts.pageEligibility (fail closed)');
    }
  }
}

async function observe(
  opts: CrawlOptions,
  record: RawPageRecord,
): Promise<readonly SnapshotObservation[]> {
  if (!opts.observe) return [];
  try {
    return await opts.observe(record);
  } catch (err) {
    opts.logger.warning(
      `observe failed for ${record.url}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return [];
  }
}

async function runDiscover(
  browser: Browser,
  input: CrawlInput,
  opts: CrawlOptions,
  device: CrawlDevice,
  index: number,
  contextOptions: BrowserContextOptions,
  viewport: { width: number; height: number },
): Promise<{ store: ScreenshotStore; records: readonly RawPageRecord[] }> {
  const store = deviceStore(opts, index, device);
  await store.init();
  const session = new CrawlSession(undefined, opts.maxPages ?? 50, opts.sessionOptions);
  const context = await browser.newContext(contextOptions);
  try {
    if (opts.identify === true) {
      await installRouteGuard(context as unknown as Routable, { siteUrl: input.url });
    }
    const page = await context.newPage();
    // Polyfill esbuild helpers (see crawler-invariants.md R6)
    await page.addInitScript(`
        if (typeof globalThis.__defProp === 'undefined') {
          globalThis.__defProp = Object.defineProperty;
        }
        if (typeof globalThis.__name === 'undefined') {
          globalThis.__name = function(target, value) {
            return Object.defineProperty(target, 'name', { value: value, configurable: true });
          };
        }
      `);
    const transcript = new TranscriptCollector();
    const tuning = opts.discover ?? {};
    await runHeuristicCrawl(input.url, {
      page,
      store,
      session,
      logger: opts.logger,
      config: {
        waitAfterClick: tuning.waitAfterClick ?? 1000,
        viewportWidth: viewport.width,
        viewportHeight: viewport.height,
      },
      ...(opts.claude ? { claude: opts.claude } : {}),
      maxIterations: tuning.maxIterations ?? 80,
      maxDurationMs: tuning.maxDurationMs ?? 10 * 60 * 1000,
      enoughPages: tuning.enoughPages ?? 12,
      transcript,
      ...(tuning.modeOverride ? { modeOverride: tuning.modeOverride } : {}),
    });
    const entries = transcript.toJSON();
    if (entries.length > 0) await store.writeTranscript(entries);
    return { store, records: [...session.getPages()] };
  } finally {
    await context.close().catch(() => {});
  }
}

async function crawlDevice(
  browser: Browser,
  input: CrawlInput,
  opts: CrawlOptions,
  device: CrawlDevice,
  index: number,
  refused: RefusedUrl[],
  failed: FailedUrl[],
  skipped: SkippedUrl[],
  popups: BlockedPopup[],
): Promise<{ pages: SnapshotPage[]; records: readonly RawPageRecord[] }> {
  const viewport = (index === 0 ? opts.viewport : undefined) ?? DEVICE_VIEWPORTS[device];
  let contextOptions: BrowserContextOptions = buildBrowserContextOptions({
    viewportWidth: viewport.width,
    viewportHeight: viewport.height,
  });
  const identify = opts.identify ?? input.mode === 'pages';
  if (identify) contextOptions = await withAgentContextOptions(browser, contextOptions);

  if (input.mode === 'discover') {
    const { store, records } = await runDiscover(
      browser,
      input,
      opts,
      device,
      index,
      contextOptions,
      viewport,
    );
    const pages: SnapshotPage[] = [];
    for (const record of records) {
      pages.push(
        toSnapshotPage({
          record,
          device,
          runId: store.runId,
          digest: digestFromRecord(record),
          observations: await observe(opts, record),
        }),
      );
    }
    return { pages, records };
  }

  const eligibility = withVisitorFloor(opts.pageEligibility as EligibilityOptions);
  const eligibleUrls: string[] = [];
  const seen = new Set<string>();
  for (const url of input.pages ?? []) {
    if (seen.has(url)) continue;
    seen.add(url);
    const verdict = checkUrlEligibility(url, eligibility);
    if (verdict.eligible) eligibleUrls.push(url);
    else if (index === 0) refused.push({ url, reasons: verdict.reasons });
  }
  const store = deviceStore(opts, index, device);
  await store.init();
  const session = new CrawlSession(undefined, opts.maxPages ?? 50, opts.sessionOptions);
  const visited = await visitPages({
    browser,
    urls: eligibleUrls,
    contextOptions,
    identify,
    store,
    session,
    logger: opts.logger,
    viewport,
    ...(opts.fetchTimeoutMs !== undefined ? { fetchTimeoutMs: opts.fetchTimeoutMs } : {}),
  });
  if (index === 0) refused.push(...visited.refused);
  failed.push(...visited.failed);
  skipped.push(...visited.skipped);
  popups.push(...visited.popups);
  const pages: SnapshotPage[] = [];
  for (const record of visited.records) {
    const digest = visited.digests.get(record.seq) ?? digestFromRecord(record);
    pages.push(
      toSnapshotPage({
        record,
        device,
        runId: store.runId,
        digest,
        observations: await observe(opts, record),
        ...(visited.requested.has(record.seq)
          ? { requestedUrl: visited.requested.get(record.seq) as string }
          : {}),
      }),
    );
  }
  return { pages, records: visited.records };
}

/**
 * The single crawler entry point used by the lead audit (`discover`) and by
 * client workflows (`pages`). Owns the browser lifecycle (global browser slot,
 * launch, close) and the agent identity. Per-device runs are sequential; the
 * first device writes to `opts.store`, later ones to `{runId}-{device}`.
 */
export async function crawl(input: CrawlInput, opts: CrawlOptions): Promise<Snapshot> {
  validate(input, opts);
  const startedAt = new Date();
  const refused: RefusedUrl[] = [];
  const failed: FailedUrl[] = [];
  const skipped: SkippedUrl[] = [];
  const popups: BlockedPopup[] = [];
  const pages: SnapshotPage[] = [];
  const rawPages: RawPageRecord[] = [];

  opts.logger.info(`Launching browser for ${input.url}`);
  // Hold a global browser slot for the whole crawl (launch → close) so
  // concurrent crawls can't spawn unbounded headless Chromium instances.
  const releaseBrowserSlot = await acquireBrowserSlot();
  let browser: Browser;
  try {
    browser = await (opts.launchBrowser?.() ??
      (input.mode === 'pages' ? launchCookieFreeBrowser() : chromium.launch({ headless: true })));
  } catch (err) {
    releaseBrowserSlot();
    throw err;
  }

  try {
    for (const [index, device] of input.devices.entries()) {
      const result = await crawlDevice(
        browser,
        input,
        opts,
        device,
        index,
        refused,
        failed,
        skipped,
        popups,
      );
      pages.push(...result.pages);
      rawPages.push(...result.records);
    }
  } finally {
    await browser.close().catch(() => {});
    releaseBrowserSlot();
  }

  return {
    subject: input.subject,
    mode: input.mode,
    url: input.url,
    devices: input.devices,
    started_at: startedAt.toISOString(),
    duration_ms: Date.now() - startedAt.getTime(),
    pages,
    refused,
    failed,
    skipped,
    blocked_popups: popups,
    rawPages,
  };
}
