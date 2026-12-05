/**
 * Dedupe-screenshots step — removes visually duplicate full-page screenshots
 * using perceptual hashing (dHash) before classification.
 *
 * Contract:
 *   - Input: `crawl-funnel` step's `CrawlStepOutput` (raw pages).
 *   - Output: `CrawlStepOutput` — same schema, filtered pages.
 *   - Toggled via `DEDUPE_SCREENSHOTS` env var (default: `"true"`).
 *     When `"false"`, passes all pages through unchanged.
 *
 * This step sits between crawl-funnel and classify-sections in the DAG,
 * catching visually identical pages that passed the structural hash dedup
 * (which hashes headings + button labels + form fields). Pages with different
 * DOM structure but identical appearance (e.g. React re-renders, different
 * template versions) produce different structural hashes but look the same.
 */
import { z } from "zod";
import type { WorkflowStep } from "../../../core/types.js";
import { StepError } from "../../../core/errors.js";
import { CrawlStepOutputSchema, type CrawlStepOutput } from "../schemas.js";
import { dedupePages } from "../dedup/dedupe-pages.js";

export const dedupeScreenshotsStep: WorkflowStep<
  Record<string, unknown>,
  CrawlStepOutput
> = {
  id: "dedupe-screenshots",
  name: "Dedupe Screenshots",
  description:
    "Removes visually duplicate full-page screenshots via perceptual hashing (dHash)",
  dependencies: ["crawl-funnel"],
  inputSchema: z.record(z.string(), z.unknown()),
  outputSchema: CrawlStepOutputSchema,

  async execute(_input, context) {
    const crawl = context.getStepOutput<CrawlStepOutput>("crawl-funnel");
    if (!crawl) {
      throw new StepError(
        "dedupe-screenshots",
        "crawl-funnel step produced no output",
      );
    }

    const parsed = CrawlStepOutputSchema.safeParse(crawl);
    if (!parsed.success) {
      throw new StepError(
        "dedupe-screenshots",
        `crawl-funnel output did not match schema: ${parsed.error.message}`,
      );
    }

    const raw = parsed.data;

    // Check env var — skip dedup when explicitly disabled
    const enabled = (process.env["DEDUPE_SCREENSHOTS"] ?? "true") !== "false";
    if (!enabled) {
      console.log(
        `[dedupe-screenshots] Disabled via DEDUPE_SCREENSHOTS=false, passing through all ${raw.pages.length} pages`,
      );
      return raw;
    }

    const startedAt = Date.now();
    const { kept, removed } = await dedupePages(raw.pages);

    if (removed.length > 0) {
      console.log(
        `[dedupe-screenshots] Removed ${removed.length} visual duplicate(s) from ${raw.pages.length} pages:`,
      );
      for (const r of removed) {
        console.log(
          `  - seq ${r.page.seq} "${r.page.title}" (duplicate of seq ${r.duplicateOf})`,
        );
      }
    } else {
      console.log(
        `[dedupe-screenshots] No visual duplicates found among ${raw.pages.length} pages`,
      );
    }

    return {
      runId: raw.runId,
      startUrl: raw.startUrl,
      pages: kept as CrawlStepOutput["pages"],
      cacheStats: raw.cacheStats,
      durationMs: raw.durationMs + (Date.now() - startedAt),
    };
  },
};
