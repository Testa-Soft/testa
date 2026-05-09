/**
 * Classify-sections step — enriches raw crawl pages with canonical
 * semantic slugs via one Haiku call per page.
 *
 * Contract:
 *   - Input: `dedupe-screenshots` step's `CrawlStepOutput` (deduped raw pages).
 *   - Output: `ClassifyStepOutput` — pages become `PageRecord`s with
 *     `pageRole` + per-section `{sectionRole, hook, semanticSlug,
 *     classifiedBy}` fields, plus a keyed `sectionIndex` and
 *     classification stats.
 *   - Never fails on LLM errors: any per-page failure falls through
 *     `applyClassification` to the deterministic label-derived fallback
 *     path, and the page gets `classifiedBy: "fallback"` with warnings
 *     emitted via the scouts' `warnOnce` harness.
 *
 * Bounded concurrency: runs at most `CLASSIFY_CONCURRENCY` Haiku calls
 * in parallel so we don't hammer the Anthropic 429 rate limit during
 * large crawls. The scouts already saturate the budget during the crawl
 * itself — classification is a second, smaller wave.
 */
import type Anthropic from "@anthropic-ai/sdk";
import { createAnthropicClient } from "../../../ai/anthropic-provider.js";
import { z } from "zod";
import type { WorkflowStep } from "../../../core/types.js";
import { StepError } from "../../../core/errors.js";
import {
  ClassifyStepOutputSchema,
  CrawlStepOutputSchema,
  type ClassifyStepOutput,
  type CrawlStepOutput,
  type PageRecord,
  type RawPageRecord,
  type SectionIndexEntry,
} from "../schemas.js";
import { SemanticSlugAllocator } from "../classification/semantic-slug.js";
import {
  applyClassification,
  type ApplyClassificationResult,
} from "../classification/apply-classification.js";
import {
  classifyPage,
  isClassifyFallback,
} from "../classification/classify-page.js";
import { pLimit } from "../crawler/async-utils.js";
import { MODELS } from "../../../config.js";

const DEFAULT_HAIKU_MODEL = MODELS.claudeHaiku;
const CLASSIFY_CONCURRENCY = 3;

export interface ClassifySectionsStepOptions {
  /** Optional API key override (falls back to ANTHROPIC_API_KEY). */
  readonly apiKey?: string;
  /** Optional model override (defaults to Haiku 4.5). */
  readonly model?: string;
  /**
   * Optional pre-built Anthropic client — only used in tests so the
   * step can run without a real API key. If provided, `apiKey` is
   * ignored.
   */
  readonly client?: Anthropic;
  /**
   * Optional concurrency override for the per-page Haiku calls.
   * Defaults to {@link CLASSIFY_CONCURRENCY}.
   */
  readonly concurrency?: number;
}

export function createClassifySectionsStep(
  options: ClassifySectionsStepOptions = {},
): WorkflowStep<Record<string, unknown>, ClassifyStepOutput> {
  // Funnel-crawl Haiku stays on the direct API for now — Haiku is less
  // rate-pressured than Sonnet during peak hours, and the per-page tool
  // loop here is short enough that Bedrock's per-call overhead would
  // dominate. Override via the `client` option for tests or future
  // experimentation.
  const client =
    options.client ??
    createAnthropicClient({
      provider: "direct",
      ...(options.apiKey !== undefined ? { apiKey: options.apiKey } : {}),
    });
  const model =
    options.model ??
    process.env["FUNNEL_CRAWL_MODEL"] ??
    DEFAULT_HAIKU_MODEL;
  const concurrency = Math.max(1, options.concurrency ?? CLASSIFY_CONCURRENCY);

  return {
    id: "classify-sections",
    name: "Classify Sections",
    description:
      "Assigns semantic slugs (pageRole/sectionRole__hook) to every captured section via Haiku classification",
    dependencies: ["dedupe-screenshots"],
    inputSchema: z.record(z.string(), z.unknown()),
    outputSchema: ClassifyStepOutputSchema,

    async execute(_input, context) {
      const crawl = context.getStepOutput<CrawlStepOutput>("dedupe-screenshots");
      if (!crawl) {
        throw new StepError(
          "classify-sections",
          "dedupe-screenshots step produced no output",
        );
      }

      // Defensive re-validation against the raw crawl schema — the
      // engine already validates step outputs, but this guards against
      // a future schema drift where crawl-funnel's output shape
      // changes without a corresponding classify-sections update.
      const parsed = CrawlStepOutputSchema.safeParse(crawl);
      if (!parsed.success) {
        throw new StepError(
          "classify-sections",
          `crawl-funnel output did not match schema: ${parsed.error.message}`,
        );
      }

      const raw = parsed.data;
      const startedAt = Date.now();

      // One Haiku call per page, bounded concurrency. The harness
      // inside `classifyPage` guarantees no call ever throws — a
      // failing call resolves to the empty sentinel, which
      // `applyClassification` treats as the null/no-signal case.
      const tasks = raw.pages.map((rawPage) => async () => {
        const llmResult = await classifyPage(rawPage, client, model);
        return { rawPage, llmResult };
      });
      const classifyResults = await pLimit(concurrency, tasks);

      // Single shared allocator across the whole run so slugs are
      // globally unique (a section's semanticSlug becomes a stable
      // cross-page key in the sectionIndex).
      const allocator = new SemanticSlugAllocator();
      const pages: PageRecord[] = [];
      const sectionIndex: Record<string, SectionIndexEntry> = {};
      let haikuOk = 0;
      let haikuPartial = 0;
      let fallback = 0;

      for (const { rawPage, llmResult } of classifyResults) {
        const llmPage = isClassifyFallback(llmResult) ? null : llmResult;
        const result: ApplyClassificationResult = applyClassification(
          rawPage,
          llmPage,
          allocator,
        );
        pages.push(result.page);
        for (const entry of result.indexEntries) {
          sectionIndex[entry.semanticSlug] = { ...entry, runId: raw.runId };
        }
        if (result.page.classifiedBy === "haiku") haikuOk++;
        else if (result.page.classifiedBy === "haiku-partial") haikuPartial++;
        else fallback++;
      }

      // Preserve crawl-level stats in the output so the manifest
      // step can surface them unchanged. The classify step's own
      // duration is folded into the aggregate via a fresh
      // `durationMs` that tracks only this step.
      return {
        runId: raw.runId,
        startUrl: raw.startUrl,
        pages,
        sectionIndex,
        classificationStats: {
          haikuOk,
          haikuPartial,
          fallback,
          collisionsResolved: allocator.collisionsResolved,
        },
        cacheStats: raw.cacheStats,
        durationMs: raw.durationMs + (Date.now() - startedAt),
      };
    },
  };
}

// Re-export the raw helpers so existing consumers that import them
// from this file keep working. New code should import directly from
// `../classification/*`.
export {
  applyClassification,
  SemanticSlugAllocator,
};
export type { RawPageRecord, PageRecord, SectionIndexEntry };
