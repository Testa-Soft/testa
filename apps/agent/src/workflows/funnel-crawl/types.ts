/**
 * Internal types for the funnel-crawl workflow.
 * Public/serialized shapes live in `./schemas.ts`.
 */

// ─── Page snapshot (extracted in-browser for the LLM) ───

export interface PageSnapshotElement {
  readonly tag: string;
  readonly type: string | null;
  readonly text: string;
  readonly href: string | null;
  readonly name: string | null;
  readonly placeholder: string | null;
  readonly required: boolean;
  readonly selector: string;
  readonly aboveFold: boolean;
  /**
   * Page region the element lives in. Drives conversion-first branch
   * prioritization: main-content CTAs are followed first, header/footer/nav
   * only after the main path is exhausted. Optional for back-compat with
   * hand-built test fixtures — consumers treat `undefined` as "main".
   */
  readonly region?: 'header' | 'footer' | 'nav' | 'main';
}

export interface PageSnapshotFormField {
  readonly tag: string;
  readonly type: string | null;
  readonly name: string | null;
  readonly placeholder: string | null;
  readonly required: boolean;
  readonly selector: string;
}

export interface PageSnapshotForm {
  readonly selector: string;
  readonly fields: readonly PageSnapshotFormField[];
  readonly submitSelector: string | null;
}

export interface PageSnapshotLink {
  readonly href: string;
  readonly text: string;
  readonly selector: string;
  readonly aboveFold: boolean;
}

/**
 * Diagnostic counters for the link-extraction pass. Populated by
 * `extractPageSnapshot` so the crawl loop can log why the captured link
 * count is low (e.g. hitting the cap, tons of cross-origin refs, etc.).
 */
export interface PageSnapshotLinkStats {
  readonly totalAnchors: number;
  readonly sameOriginCount: number;
  readonly visibleCount: number;
  readonly capHit: boolean;
}

export interface PageSnapshot {
  readonly title: string;
  readonly headings: readonly string[];
  readonly bodyText: string;
  readonly elements: readonly PageSnapshotElement[];
  readonly forms: readonly PageSnapshotForm[];
  readonly links: readonly PageSnapshotLink[];
  readonly linkStats?: PageSnapshotLinkStats;
}

// ─── Snapshot diff ───

export interface SnapshotDiffResult {
  readonly structureChanged: boolean;
  readonly summary: string;
}

// ─── Section detection ───

export interface SectionInfo {
  readonly selector: string;
  readonly tag: string;
  readonly role: string | undefined;
  readonly label: string;
  readonly headingText: string | undefined;
  readonly bounds: Readonly<{ x: number; y: number; width: number; height: number }>;
  readonly elementCount: number;
  readonly depth: number;
}

// ─── Crawl queue request ───

export interface CrawlActionTrail {
  readonly type: string;
  readonly selector: string;
  readonly label: string;
}

export interface CrawlRequest {
  readonly url: string;
  readonly uniqueKey: string;
  readonly directUrl: string | null;
  readonly actions: readonly CrawlActionTrail[];
  readonly depth: number;
  readonly branchIndex?: number;
  readonly branchTotal?: number;
  readonly branchLabel?: string;
}

// ─── Crawler logger (matches the shape the port needs) ───

export interface CrawlerLogger {
  info(msg: string): void;
  warning(msg: string): void;
  error(msg: string): void;
}

// ─── LLM adapter ───

export interface AnalyzePageOptions {
  readonly skipCache?: boolean;
  readonly actionContext?: string;
  /**
   * Upper bound on how many `branch` actions the orchestrator may emit.
   * Passed through from the per-run crawl budget; defaults to 6 when
   * omitted. Used by the deterministic orchestrator to clip the nav-scout
   * output after CTAs have already been emitted as branches.
   */
  readonly maxBranches?: number;
  /**
   * URLs the crawler has already visited in this run. Passed through
   * to the LLM orchestrator so it can prefer new URLs over revisits.
   * Purely informational — the crawler itself dedupes on enqueue, so
   * the planner's job here is to avoid wasting branches on known URLs.
   */
  readonly priorVisitedUrls?: readonly string[];
  /**
   * How many more pages the crawler is allowed to capture. Passed to
   * the LLM orchestrator as context so it can prioritize direct
   * goal-paths when budget is tight. Informational only.
   */
  readonly crawlBudgetRemaining?: number;
}

export interface CacheStats {
  readonly cacheHits: number;
  readonly cacheMisses: number;
  readonly cacheSize: number;
}
