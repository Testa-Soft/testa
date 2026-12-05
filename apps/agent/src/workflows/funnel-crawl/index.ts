import { WorkflowBuilder } from "../../core/workflow-builder.js";
import type { Workflow } from "../../core/types.js";
import type { ClaudeClient } from "../../ai/claude-client.js";
import { FunnelCrawlInputSchema } from "./schemas.js";
import { createCrawlFunnelStep } from "./steps/crawl-funnel-step.js";
import { dedupeScreenshotsStep } from "./steps/dedupe-screenshots-step.js";
import { createClassifySectionsStep } from "./steps/classify-sections-step.js";
import { writeManifestStep } from "./steps/write-manifest-step.js";
import type { CrawlerLogger } from "./types.js";

export {
  FunnelCrawlInputSchema,
  FunnelCrawlOutputSchema,
  CrawlStepOutputSchema,
  ClassifyStepOutputSchema,
  PageRecordSchema,
  SectionRecordSchema,
  type FunnelCrawlInput,
  type FunnelCrawlOutput,
  type CrawlStepOutput,
  type ClassifyStepOutput,
  type PageRecord,
  type SectionRecord,
} from "./schemas.js";

export {
  buildWebhookPayload,
  fireCrawlWebhook,
  type CrawlWebhookPayload,
} from "./webhook.js";

/**
 * Build the "funnel-crawl" workflow — a four-step DAG:
 *   Layer 0: crawl-funnel         (drives browser, captures screenshots)
 *   Layer 1: dedupe-screenshots   (removes visually duplicate pages via dHash)
 *   Layer 2: classify-sections    (assigns semantic slugs to every section)
 *   Layer 3: write-manifest       (serializes manifest.json with slug index)
 *
 * The final output exposes stable API URLs (`/screenshots/{runId}/...`)
 * for every full-page and per-section screenshot, plus a single
 * `manifestUrl` that lists them all and a semantic `sectionIndex` keyed
 * by `{pageRole}/{sectionRole}__{hook}` slugs.
 */
export function buildFunnelCrawlWorkflow(options?: {
  readonly apiKey?: string;
  readonly logger?: CrawlerLogger;
  readonly claude?: ClaudeClient;
}): Workflow {
  return new WorkflowBuilder("funnel-crawl")
    .description(
      "Crawls a web funnel via a headless browser and captures full-page plus per-section screenshots (port of testa-funnel-crawler)",
    )
    .input(FunnelCrawlInputSchema)
    .step(createCrawlFunnelStep(options))
    .step(dedupeScreenshotsStep)
    .step(
      createClassifySectionsStep(
        options?.apiKey !== undefined ? { apiKey: options.apiKey } : {},
      ),
    )
    .step(writeManifestStep)
    .build();
}
