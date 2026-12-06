import crypto from 'node:crypto';
import type { RawPageRecord } from '../schemas.js';
import type { IneligibleReason } from './url-eligibility.js';

export type CrawlDevice = 'desktop' | 'mobile';
export type CrawlMode = 'discover' | 'pages';

export interface CrawlSubject {
  readonly kind: 'lead' | 'project';
  readonly id: string;
}

export interface CrawlInput {
  readonly url: string;
  /** `discover` = heuristic funnel crawl (leads); `pages` = exactly `pages` (clients). */
  readonly mode: CrawlMode;
  /** Required for `pages` mode. */
  readonly pages?: readonly string[];
  readonly devices: readonly CrawlDevice[];
  readonly subject: CrawlSubject;
}

export interface SnapshotObservation {
  readonly kind: string;
  readonly text: string;
}

export interface PageDigest {
  /**
   * `dom`: hash of the rendered body text, taken at fetch time (`pages` mode).
   * `record`: hash of title + section labels/headings, derived from the capture
   * record (`discover` mode, where the crawler core does not keep page text).
   */
  readonly source: 'dom' | 'record';
  readonly sha256: string;
  readonly text_length: number;
  readonly headings: readonly string[];
}

export interface SnapshotPage {
  readonly seq: number;
  /** The URL the page was captured at: the final URL after any redirect. */
  readonly url: string;
  /** The URL that was requested (equals `url` unless it redirected). */
  readonly requested_url: string;
  readonly page_type: string;
  readonly device: CrawlDevice;
  readonly title: string;
  readonly is_terminal: boolean;
  readonly run_id: string;
  readonly screenshots: {
    /** Storage keys: `{run_id}/{path relative to the screenshot root}`. */
    readonly full: string;
    readonly sections: readonly string[];
    readonly active_state?: string;
  };
  readonly digest: PageDigest;
  readonly observations: readonly SnapshotObservation[];
}

export type RefusalReason =
  | IneligibleReason
  /** An HTTP redirect hop led off the site / to an auth or account URL. */
  | 'redirected_off_site'
  | 'redirected_to_ineligible'
  /** The page itself (JS, link, meta refresh) tried to navigate off the site / to an auth or account URL. */
  | 'navigation_off_site'
  | 'navigation_to_ineligible';

export interface RefusedUrl {
  readonly url: string;
  readonly reasons: readonly RefusalReason[];
}

/** An eligible URL that was opened but produced no new capture. */
export interface SkippedUrl {
  readonly url: string;
  readonly reason: 'duplicate_state' | 'page_cap';
}

/** A new page (popup, `target=_blank`) the crawled page opened; it was closed at once. */
export interface BlockedPopup {
  /** URL of the page that opened it. */
  readonly opener: string;
  /** URL of the popup when it was closed (often `about:blank`: it had not navigated yet). */
  readonly url: string;
}

export type FailureReason = 'redirect_loop' | 'too_many_redirects';

export interface FailedUrl {
  readonly url: string;
  readonly error: string;
  /** Set when the failure has a known cause (redirect loops); absent for generic fetch errors. */
  readonly reason?: FailureReason;
}

export interface Snapshot {
  readonly subject: CrawlSubject;
  readonly mode: CrawlMode;
  readonly url: string;
  readonly devices: readonly CrawlDevice[];
  readonly started_at: string;
  readonly duration_ms: number;
  readonly pages: readonly SnapshotPage[];
  /** `pages` mode: URLs that were not opened because they are ineligible. */
  readonly refused: readonly RefusedUrl[];
  /** `pages` mode: eligible URLs that could not be fetched. */
  readonly failed: readonly FailedUrl[];
  /** `pages` mode: eligible URLs opened but not captured (duplicate state, page cap). */
  readonly skipped: readonly SkippedUrl[];
  /** `pages` mode: popups the crawled pages opened (all closed immediately, never navigated further). */
  readonly blocked_popups: readonly BlockedPopup[];
  /**
   * The crawler's own page records, in capture order (all devices). The lead
   * audit's dedup / classify / manifest stages consume these unchanged.
   */
  readonly rawPages: readonly RawPageRecord[];
}

const HEADING_LIMIT = 12;

export function sha256Hex(text: string): string {
  return crypto.createHash('sha256').update(text).digest('hex');
}

export function digestFromText(bodyText: string, headings: readonly string[]): PageDigest {
  const normalized = bodyText.replace(/\s+/g, ' ').trim();
  return {
    source: 'dom',
    sha256: sha256Hex(normalized),
    text_length: normalized.length,
    headings: headings.slice(0, HEADING_LIMIT),
  };
}

export function digestFromRecord(record: RawPageRecord): PageDigest {
  const headings = record.sections
    .map((s) => s.headingText ?? s.label)
    .filter((h): h is string => typeof h === 'string' && h.length > 0);
  const basis = [record.title, ...headings].join('\n');
  return {
    source: 'record',
    sha256: sha256Hex(basis),
    text_length: basis.length,
    headings: headings.slice(0, HEADING_LIMIT),
  };
}

function storageKey(runId: string, relativePath: string): string {
  return `${runId}/${relativePath}`;
}

export function toSnapshotPage(args: {
  readonly record: RawPageRecord;
  readonly device: CrawlDevice;
  readonly runId: string;
  readonly digest: PageDigest;
  readonly observations: readonly SnapshotObservation[];
  readonly requestedUrl?: string;
}): SnapshotPage {
  const { record, device, runId, digest, observations } = args;
  return {
    seq: record.seq,
    url: record.url,
    requested_url: args.requestedUrl ?? record.url,
    page_type: record.pageType,
    device,
    title: record.title,
    is_terminal: record.isTerminal,
    run_id: runId,
    screenshots: {
      full: storageKey(runId, record.fullPageScreenshot),
      sections: record.sections.map((s) => storageKey(runId, s.screenshotPath)),
      ...(record.activeStateScreenshot !== undefined
        ? { active_state: storageKey(runId, record.activeStateScreenshot) }
        : {}),
    },
    digest,
    observations,
  };
}
