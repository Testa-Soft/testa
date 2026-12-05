import type { RawPageRecord } from "../schemas.js";

/**
 * Safety ceiling on the number of DISTINCT screenshot states we'll
 * capture for a single URL. The real dedupe key is (url, contentHash),
 * so this only bites on pathological SPAs that mutate their DOM on
 * every scroll/mouse move and produce an unbounded stream of unique
 * hashes at the same URL.
 *
 * Set to 3: covers initial view, post-interaction state, and one buffer.
 * Quiz funnels with many steps at the same URL now progress via LLM
 * rather than accumulating duplicate states — the LLM picks an option
 * and advances, producing genuinely new URLs/states rather than re-capturing
 * the same quiz step with minor DOM differences.
 */
const MAX_STATES_PER_URL = 3;

/** Default total page budget per crawl session. */
const DEFAULT_MAX_PAGES = 50;

export interface CrawlSessionStats {
  readonly pagesCaptured: number;
  readonly pagesRemaining: number;
  readonly terminalsFound: number;
  readonly maxPages: number;
}

/**
 * Mutable per-run state that outlives a single request handler invocation.
 *
 * Matches the `globalSeenHashes`, `globalVisitedUrls`, `collectedScreenshots`,
 * `screenshotCounter`, and `screenshotsPerUrl` variables from the original
 * funnel-crawler main.js, but lives in an instance rather than module scope
 * so concurrent crawls (or repeated runs in the same process) stay isolated.
 *
 * Screenshot cap semantics: keyed by `(url, contentHash)` pair, not URL
 * alone, so SPA state progression on stable URLs is captured fully. A
 * safety ceiling of `maxStatesPerUrl` distinct hashes per URL guards
 * against pathological infinite-DOM-mutation pages.
 */
/** Options for CrawlSession constructor (3rd parameter). */
export interface CrawlSessionOptions {
  /**
   * Optional callback fired after each page is added via `addPage()`.
   * Invoked fire-and-forget — errors are logged but never thrown.
   */
  readonly onPageCaptured?: (page: RawPageRecord) => void | Promise<void>;
}

export class CrawlSession {
  readonly maxStatesPerUrl: number;
  readonly maxPages: number;

  private readonly globalSeenHashes = new Set<string>();
  private readonly globalVisitedUrls = new Set<string>();
  /**
   * Per-URL set of content hashes we've already screenshotted.
   * The outer Map keys by normalized URL; the inner Set stores the
   * distinct content hashes captured for that URL.
   */
  private readonly screenshotStatesPerUrl = new Map<string, Set<string>>();
  private readonly collectedPages: RawPageRecord[] = [];
  private pageSeq = 0;
  private terminalCount = 0;
  private readonly onPageCaptured?: (page: RawPageRecord) => void | Promise<void>;

  constructor(
    maxStatesPerUrl = MAX_STATES_PER_URL,
    maxPages = DEFAULT_MAX_PAGES,
    options?: CrawlSessionOptions,
  ) {
    this.maxStatesPerUrl = maxStatesPerUrl;
    this.maxPages = maxPages;
    this.onPageCaptured = options?.onPageCaptured;
  }

  hasSeenHash(hash: string): boolean {
    return this.globalSeenHashes.has(hash);
  }

  markHashSeen(hash: string): void {
    this.globalSeenHashes.add(hash);
  }

  hasVisitedUrl(normalizedUrl: string): boolean {
    return this.globalVisitedUrls.has(normalizedUrl);
  }

  markUrlVisited(normalizedUrl: string): void {
    this.globalVisitedUrls.add(normalizedUrl);
  }

  /**
   * Snapshot of URLs the crawler has visited so far. Returned as a
   * read-only array so the LLM orchestrator can use it as context
   * (informational only — the session is the source of truth for
   * dedupe on enqueue).
   */
  getVisitedUrls(): readonly string[] {
    return Array.from(this.globalVisitedUrls);
  }

  /**
   * Number of DISTINCT content hashes captured for this URL.
   * This is the semantic replacement for the old per-URL counter —
   * it now reflects how many unique states we've screenshotted, not
   * raw call count.
   */
  countScreenshotsForUrl(normalizedUrl: string): number {
    return this.screenshotStatesPerUrl.get(normalizedUrl)?.size ?? 0;
  }

  /**
   * Eligibility check for capturing a screenshot of a given state.
   *
   * Returns `false` if:
   *   1. This exact `(url, contentHash)` pair was already captured
   *      (per-state dedupe — we already have this screenshot), OR
   *   2. The number of distinct states already captured for this URL
   *      has reached `maxStatesPerUrl` (safety ceiling against
   *      pathological infinite SPAs).
   *
   * Otherwise returns `true`.
   */
  canScreenshot(normalizedUrl: string, contentHash: string): boolean {
    const states = this.screenshotStatesPerUrl.get(normalizedUrl);
    if (!states) return true;
    if (states.has(contentHash)) return false;
    if (states.size >= this.maxStatesPerUrl) return false;
    return true;
  }

  /**
   * Record that we've captured a screenshot for this `(url, contentHash)`
   * state. Idempotent — recording the same pair twice is a no-op.
   */
  recordScreenshot(normalizedUrl: string, contentHash: string): void {
    const existing = this.screenshotStatesPerUrl.get(normalizedUrl);
    if (existing) {
      existing.add(contentHash);
      return;
    }
    this.screenshotStatesPerUrl.set(normalizedUrl, new Set([contentHash]));
  }

  nextPageSeq(): number {
    this.pageSeq += 1;
    return this.pageSeq;
  }

  /** Returns true when the current page count has reached the session budget. */
  hasReachedPageCap(): boolean {
    return this.collectedPages.length >= this.maxPages;
  }

  /** Budget / progress snapshot for surfacing to the agent. */
  getStats(): CrawlSessionStats {
    return {
      pagesCaptured: this.collectedPages.length,
      pagesRemaining: Math.max(0, this.maxPages - this.collectedPages.length),
      terminalsFound: this.terminalCount,
      maxPages: this.maxPages,
    };
  }

  addPage(page: RawPageRecord): void {
    this.collectedPages.push(page);
    if (page.isTerminal) {
      this.terminalCount += 1;
    }

    // Fire-and-forget: callback errors are logged but never thrown
    if (this.onPageCaptured) {
      Promise.resolve()
        .then(() => this.onPageCaptured!(page))
        .catch((err) => {
          console.warn(
            `[CrawlSession] onPageCaptured callback error for page ${page.seq}:`,
            err instanceof Error ? err.message : err,
          );
        });
    }
  }

  /**
   * Patch the last captured page record in-place (immutable spread).
   *
   * Used to attach the post-interaction active-state screenshot fields after
   * a Tier 1 action succeeded without navigating away from the page.
   * No-op if the pages list is empty.
   */
  patchLastPage(patch: Partial<RawPageRecord>): void {
    const last = this.collectedPages[this.collectedPages.length - 1];
    if (!last) return;
    this.collectedPages[this.collectedPages.length - 1] = { ...last, ...patch };
  }

  /**
   * Promote the most-recently captured page to a terminal, if it matches the
   * given URL and isn't already terminal. Returns true when a promotion
   * happened.
   *
   * Needed because payment surfaces (Stripe/Primer/PayPal SDKs) frequently load
   * a fraction of a second AFTER the page is captured — the page is recorded as
   * non-terminal, then the PSP network evidence (or the LLM judge) concludes it
   * IS a terminal. This back-patches the record and bumps the terminal count so
   * the manifest reflects reality. Immutable spread; keeps terminalCount in sync.
   */
  promoteLastPageToTerminal(url: string, reasoning: string): boolean {
    const idx = this.collectedPages.length - 1;
    const last = this.collectedPages[idx];
    if (!last) return false;
    if (last.url !== url) return false;
    if (last.isTerminal) return false;
    this.collectedPages[idx] = {
      ...last,
      isTerminal: true,
      pageType: "checkout",
      reasoning,
    };
    this.terminalCount += 1;
    return true;
  }

  /**
   * Remove a previously captured page by its sequence number, freeing
   * one slot in the page budget. The content hash remains tracked in
   * `screenshotStatesPerUrl` so the same content won't be re-captured.
   *
   * Returns the removed record, or `undefined` if not found.
   */
  removePage(pageSeq: number): RawPageRecord | undefined {
    const idx = this.collectedPages.findIndex((p) => p.seq === pageSeq);
    if (idx === -1) return undefined;
    const [removed] = this.collectedPages.splice(idx, 1);
    if (removed!.isTerminal) {
      this.terminalCount = Math.max(0, this.terminalCount - 1);
    }
    return removed;
  }

  getPages(): readonly RawPageRecord[] {
    return this.collectedPages;
  }

  // ── Spin/loop detection ──

  /**
   * Track consecutive failures per selector. Key is a normalized
   * `tool:selector` string, value is the failure count.
   */
  private readonly failureCounts = new Map<string, number>();

  /** Record a failed action. Returns the new failure count. */
  recordFailure(tool: string, selector: string): number {
    const key = `${tool}:${selector}`;
    const count = (this.failureCounts.get(key) ?? 0) + 1;
    this.failureCounts.set(key, count);
    return count;
  }

  /** Clear the failure counter for a selector (call on success). */
  clearFailure(tool: string, selector: string): void {
    this.failureCounts.delete(`${tool}:${selector}`);
  }

  /** Recent consecutive failures for a selector. */
  getFailureCount(tool: string, selector: string): number {
    return this.failureCounts.get(`${tool}:${selector}`) ?? 0;
  }

  /**
   * Budget recovery: prune redundant quiz pages to free slots.
   *
   * Keeps: the first quiz page, every `sampleEvery`th quiz page, and the
   * last `keepLast` quiz pages. Removes the rest. Only touches non-terminal
   * pages with `pageType === "quiz"`.
   *
   * Returns the number of pages removed.
   */
  pruneQuizPages(sampleEvery: number, keepLast: number): number {
    const quizPages = this.collectedPages.filter(
      (p) => p.pageType === "quiz" && !p.isTerminal,
    );
    if (quizPages.length <= keepLast + 1) return 0; // nothing worth pruning

    // Determine which quiz pages to keep
    const keepSeqs = new Set<number>();

    // Always keep the first quiz page
    keepSeqs.add(quizPages[0]!.seq);

    // Keep every Nth (0-indexed: 0, sampleEvery, 2*sampleEvery, ...)
    for (let i = 0; i < quizPages.length; i++) {
      if (i % sampleEvery === 0) {
        keepSeqs.add(quizPages[i]!.seq);
      }
    }

    // Always keep the last N quiz pages
    for (let i = Math.max(0, quizPages.length - keepLast); i < quizPages.length; i++) {
      keepSeqs.add(quizPages[i]!.seq);
    }

    // Remove pages not in the keep set
    const toRemove = quizPages.filter((p) => !keepSeqs.has(p.seq));
    for (const page of toRemove) {
      this.removePage(page.seq);
    }

    return toRemove.length;
  }
}
