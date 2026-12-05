import { z } from "zod";
import { WebsiteUrlSchema } from "../../shared/url.js";

// ─── Semantic slug constants ───

export const PAGE_ROLE_MAX_LEN = 40;
export const SECTION_ROLE_MAX_LEN = 40;
export const HOOK_MAX_LEN = 60;
export const SEMANTIC_SLUG_MAX_LEN = 120;

/**
 * A single semantic segment (pageRole, sectionRole, or hook).
 * Lowercase, must start with an alnum, may contain [a-z0-9_-].
 */
export const SEMANTIC_SEGMENT_RE = /^[a-z0-9][a-z0-9_-]*$/;

/**
 * A full semantic slug of the form `{pageRole}/{sectionRole}__{hook}[-N]`.
 * The optional trailing `-N` is the allocator collision suffix.
 */
export const SEMANTIC_SLUG_RE =
  /^[a-z0-9][a-z0-9_-]*\/[a-z0-9][a-z0-9_-]*__[a-z0-9][a-z0-9_-]*(?:-\d+)?$/;

export const ClassifiedBySchema = z.enum([
  "haiku",
  "haiku-partial",
  "fallback",
]);

export type ClassifiedBy = z.infer<typeof ClassifiedBySchema>;

// ─── Input ───

export const FunnelCrawlInputSchema = z.object({
  /** Accepts incomplete input (`example.com`); normalized to a full URL. */
  startUrl: WebsiteUrlSchema,
  maxDepth: z.number().int().min(1).max(100).default(20),
  maxBranches: z.number().int().min(1).max(20).default(6),
  maxPages: z.number().int().min(5).max(200).default(50),
  /** Max iterations of the heuristic loop. Hard upper bound on work. */
  maxIterations: z.number().int().min(5).max(500).default(80),
  /**
   * Wall-clock budget for the heuristic loop. When exceeded, the loop
   * exits gracefully and downstream steps run on whatever was captured.
   * Defends against pages that drag (disabled buttons, iframe traps,
   * impact.com-style multi-step quizzes) by bounding total time.
   */
  maxDurationMs: z.number().int().min(30_000).max(1_800_000).default(300_000),
  /**
   * Early-exit page count: once this many distinct pages have been
   * captured AND at least one terminal page (checkout/payment/signup)
   * has been reached, the loop exits even if budget remains. The
   * terminal-found guard prevents premature exit on funnels with deep
   * quizzes — without it, sites like bioma's 19-question quiz would
   * stop right before reaching checkout.
   * Effective threshold is min(enoughPages, maxPages).
   */
  enoughPages: z.number().int().min(2).max(200).default(30),
  waitAfterClick: z.number().int().min(100).max(10_000).default(1000),
  viewportWidth: z.number().int().min(320).max(1920).default(1440),
  viewportHeight: z.number().int().min(480).max(1920).default(1080),
  runId: z.string().optional(),
  /**
   * Human-readable name for the crawl run (e.g. "bioma health").
   * Slugified into the runId: "bioma-health", "bioma-health-2", etc.
   * Ignored if `runId` is explicitly provided.
   */
  name: z.string().max(120).optional(),
  llmModel: z.string().optional(),
  captureSections: z.boolean().default(true),
  /**
   * Optional crawl objective hint. When set, the agent can use this to
   * prioritize which paths to explore and which screenshots to keep.
   * Examples: "lead_gen", "quiz_funnel", "checkout", "signup", "aov".
   * Not currently wired into prompt logic — placeholder for future use.
   */
  objective: z.string().optional(),
  /**
   * Site-mode override. "auto" (default) runs the detector on the first
   * crawled page. Explicit values pin the mode for the whole crawl, which
   * is useful for debugging or for customer-specified scenarios.
   *
   * In Phase 1 the mode is detected and logged but does NOT change crawl
   * behavior — the dial is wired through so later phases can light it up
   * without further schema changes.
   *
   * The env var CRAWLER_LEGACY_MODE=true overrides this entirely and
   * forces "funnel" mode (current pre-detector behavior) as an emergency
   * revert.
   */
  mode: z.enum(["auto", "funnel", "ecommerce", "landing"]).default("auto"),
  /**
   * Test email used when filling forms during crawling.
   * Defaults to "mbagdonas6@gmail.com".
   */
  testEmail: z.string().email().default("mbagdonas6@gmail.com"),
  /**
   * URL to POST results to when crawl finishes. Matches the old
   * testa-funnel-crawler webhook contract.
   */
  webhookUrl: z.string().url().optional(),
  /**
   * Secret sent as `X-Webhook-Secret` header in the webhook POST.
   */
  webhookSecret: z.string().optional(),
});

export type FunnelCrawlInput = z.infer<typeof FunnelCrawlInputSchema>;

// ─── Records ───

export const SectionBoundsSchema = z.object({
  x: z.number(),
  y: z.number(),
  width: z.number(),
  height: z.number(),
});

/**
 * Raw section as produced by the crawl-funnel step (before semantic
 * classification). Has a label-derived slug but no semantic fields.
 * The classify-sections step enriches this into {@link SectionRecordSchema}.
 */
export const RawSectionRecordSchema = z.object({
  seq: z.number().int(),
  /** Legacy label-derived slug (pre-classification). Kept for back-compat. */
  slug: z.string(),
  label: z.string(),
  tag: z.string(),
  role: z.string().optional(),
  headingText: z.string().optional(),
  bounds: SectionBoundsSchema,
  elementCount: z.number().int(),
  screenshotPath: z.string(),
  screenshotAbsolutePath: z.string(),
  sizeBytes: z.number().int(),
});

export type RawSectionRecord = z.infer<typeof RawSectionRecordSchema>;

/**
 * Enriched section record (post-classification). Extends the raw record with
 * semantic fields derived by the classify-sections step.
 */
export const SectionRecordSchema = RawSectionRecordSchema.extend({
  /** Semantic section role (e.g. "hero", "features"). */
  sectionRole: z.string().regex(SEMANTIC_SEGMENT_RE).max(SECTION_ROLE_MAX_LEN),
  /** Short content hook (e.g. "free-trial-cta"). */
  hook: z.string().regex(SEMANTIC_SEGMENT_RE).max(HOOK_MAX_LEN),
  /** Canonical semantic slug: `{pageRole}/{sectionRole}__{hook}[-N]`. */
  semanticSlug: z.string().regex(SEMANTIC_SLUG_RE).max(SEMANTIC_SLUG_MAX_LEN),
  classifiedBy: ClassifiedBySchema,
});

export type SectionRecord = z.infer<typeof SectionRecordSchema>;

export const ActionRecordSchema = z.object({
  type: z.string(),
  selector: z.string(),
  label: z.string(),
});

/**
 * Raw page as produced by the crawl-funnel step (before semantic
 * classification). Has raw sections and no semantic page fields.
 */
export const RawPageRecordSchema = z.object({
  seq: z.number().int(),
  url: z.string(),
  title: z.string(),
  pageType: z.string(),
  pathString: z.string(),
  depth: z.number().int(),
  isTerminal: z.boolean(),
  reasoning: z.string(),
  fullPageScreenshot: z.string(),
  fullPageScreenshotAbsolutePath: z.string(),
  fullPageSizeBytes: z.number().int(),
  /** Post-interaction screenshot path (relative). Present when the crawler
   * captured the page after a user selection activated a previously-greyed CTA. */
  activeStateScreenshot: z.string().optional(),
  /** Absolute path of the post-interaction screenshot for direct file access. */
  activeStateScreenshotAbsolutePath: z.string().optional(),
  sections: z.array(RawSectionRecordSchema),
  actions: z.array(ActionRecordSchema),
  capturedAt: z.string(),
});

export type RawPageRecord = z.infer<typeof RawPageRecordSchema>;

/**
 * Enriched page record (post-classification). Extends the raw page with a
 * semantic page role and a classification marker; sections are the enriched
 * variant.
 */
export const PageRecordSchema = RawPageRecordSchema.extend({
  sections: z.array(SectionRecordSchema),
  /** Semantic page role (e.g. "home", "pricing"). */
  pageRole: z.string().regex(SEMANTIC_SEGMENT_RE).max(PAGE_ROLE_MAX_LEN),
  classifiedBy: ClassifiedBySchema,
});

export type PageRecord = z.infer<typeof PageRecordSchema>;

// ─── Section index (keyed by semantic slug) ───

export const SectionIndexEntrySchema = z.object({
  semanticSlug: z.string().regex(SEMANTIC_SLUG_RE),
  runId: z.string(),
  pageSeq: z.number().int(),
  pageRole: z.string(),
  pageUrl: z.string(),
  sectionSeq: z.number().int(),
  sectionRole: z.string(),
  hook: z.string(),
  label: z.string(),
  headingText: z.string().optional(),
  bounds: SectionBoundsSchema,
  screenshotPath: z.string(),
  screenshotAbsolutePath: z.string(),
  sizeBytes: z.number().int(),
  classifiedBy: ClassifiedBySchema,
});

export type SectionIndexEntry = z.infer<typeof SectionIndexEntrySchema>;

export const ClassificationStatsSchema = z.object({
  haikuOk: z.number().int(),
  haikuPartial: z.number().int(),
  fallback: z.number().int(),
  collisionsResolved: z.number().int(),
});

export type ClassificationStats = z.infer<typeof ClassificationStatsSchema>;

// ─── Intermediate output (crawl-funnel step) ───

export const CrawlStepOutputSchema = z.object({
  runId: z.string(),
  startUrl: z.string(),
  pages: z.array(RawPageRecordSchema),
  cacheStats: z.object({
    cacheHits: z.number().int(),
    cacheMisses: z.number().int(),
    cacheSize: z.number().int(),
  }),
  durationMs: z.number().int(),
});

export type CrawlStepOutput = z.infer<typeof CrawlStepOutputSchema>;

// ─── Intermediate output (classify-sections step) ───

/**
 * Output of the classify-sections step. Takes raw crawl pages and enriches
 * them with semantic slug fields, producing the fully enriched page records
 * plus a keyed index and classification stats that the write-manifest step
 * serializes into the final manifest.
 */
export const ClassifyStepOutputSchema = z.object({
  runId: z.string(),
  startUrl: z.string(),
  pages: z.array(PageRecordSchema),
  sectionIndex: z.record(z.string(), SectionIndexEntrySchema),
  classificationStats: ClassificationStatsSchema,
  cacheStats: z.object({
    cacheHits: z.number().int(),
    cacheMisses: z.number().int(),
    cacheSize: z.number().int(),
  }),
  durationMs: z.number().int(),
});

export type ClassifyStepOutput = z.infer<typeof ClassifyStepOutputSchema>;

// ─── Final output (write-manifest step) ───

export const FunnelCrawlOutputSchema = z.object({
  runId: z.string(),
  startUrl: z.string(),
  manifestUrl: z.string(),
  manifestAbsolutePath: z.string(),
  pageCount: z.number().int(),
  sectionCount: z.number().int(),
  pages: z.array(PageRecordSchema),
  sectionIndex: z.record(z.string(), SectionIndexEntrySchema),
  classificationStats: ClassificationStatsSchema,
  durationMs: z.number().int(),
});

export type FunnelCrawlOutput = z.infer<typeof FunnelCrawlOutputSchema>;

// ─── LLM response (analyze_page tool) ───

export const LlmActionSchema = z.object({
  kind: z.enum(["fill", "advance", "branch"]),
  selector: z.string(),
  label: z.string(),
  value: z.string().optional(),
  fillType: z.enum(["text", "email", "select", "checkbox", "radio", "click"]).optional(),
});

export type LlmAction = z.infer<typeof LlmActionSchema>;

export const AnalyzeResponseSchema = z.object({
  pageType: z.enum([
    "quiz",
    "form",
    "landing",
    "product_listing",
    "product",
    "checkout",
    "results",
    "loading",
    "other",
  ]),
  actions: z.array(LlmActionSchema),
  isTerminal: z.boolean(),
  reasoning: z.string(),
});

export type AnalyzeResponse = z.infer<typeof AnalyzeResponseSchema>;
