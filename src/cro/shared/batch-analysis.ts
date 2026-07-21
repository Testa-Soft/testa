/**
 * Batched CRO analysis — two-phase pipeline for large screenshot sets.
 *
 * Phase 1 (Observe): Parallel batches each get ~10 screenshots + a text summary
 *   of ALL pages. Each batch produces page-level observations (not test ideas).
 *
 * Phase 2 (Synthesize): A single text-only call receives ALL observations +
 *   business context → generates the final test ideas via the existing schema.
 *
 * For ≤BATCH_SIZE screenshots the caller should skip this and use the single-call path.
 */

import type Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import type { ImagePart, AnalysisResult } from "./types.js";
import { generateWithClaude } from "./claude-cro.js";
import { buildObservationPrompt, buildSynthesisPrompt } from "./prompts.js";
import { getPrompt } from "../console/prompt-registry.js";
import { MODELS } from "../../config.js";
import { pLimit } from "../../workflows/funnel-crawl/crawler/async-utils.js";

// ── Configuration ──

export const DEFAULT_BATCH_SIZE = 30;
/**
 * Max concurrent Phase 1 vision batches in flight at once. Each batch is
 * a heavy Sonnet call with ~30 images attached, and unbounded
 * parallelism here was the dominant `RetryExhaustedError` source during
 * peak hours (a 200-page audit at the default batch size fans out to 7
 * concurrent calls — guaranteed to trip the rate limit). 2 is the sweet
 * spot: enough throughput to stay fast on small-to-medium audits, low
 * enough that the global Anthropic gate (Tier 2.2) absorbs overflow
 * gracefully without queuing forever. Override via env if Bedrock quota
 * proves materially higher than what we measure today.
 */
const PHASE1_CONCURRENCY = (() => {
  const raw = process.env["PHASE1_CONCURRENCY"];
  const n = raw ? Number(raw) : NaN;
  return Number.isFinite(n) && n > 0 ? n : 2;
})();

// ── Phase 1 output schema ──

const heuristicNotesSchema = z.object({
  usability: z.string(),
  clarity: z.string(),
  friction: z.string(),
  trust: z.string(),
  style: z.string(),
});

const pageObservationSchema = z.object({
  pageUrl: z.string(),
  pageTitle: z.string(),
  issues: z.array(z.string()),
  opportunities: z.array(z.string()),
  heuristicNotes: heuristicNotesSchema,
});

export const batchObservationSchema = z.object({
  pageObservations: z.array(pageObservationSchema),
  crossPagePatterns: z.array(z.string()),
  quickWins: z.array(z.string()),
});

export type BatchObservation = z.infer<typeof batchObservationSchema>;
export type PageObservation = z.infer<typeof pageObservationSchema>;

export const OBSERVATION_SCHEMA_HINT = `{
  "pageObservations": [
    {
      "pageUrl": "string",
      "pageTitle": "string",
      "issues": ["string — specific CRO issue found"],
      "opportunities": ["string — specific improvement opportunity"],
      "heuristicNotes": {
        "usability": "string",
        "clarity": "string",
        "friction": "string",
        "trust": "string",
        "style": "string"
      }
    }
  ],
  "crossPagePatterns": ["string — patterns noticed across the pages in this batch"],
  "quickWins": ["string — low-effort high-impact fixes spotted"]
}`;

// ── Observation text formatter (for reuse in roadmap) ──

/** Format batch observations as a text summary for use in text-only prompts. */
export function formatObservationsAsText(
  observations: readonly BatchObservation[],
): string {
  const allObs = observations.flatMap((b) => b.pageObservations);
  const allPatterns = observations.flatMap((b) => b.crossPagePatterns);
  const allQuickWins = observations.flatMap((b) => b.quickWins);

  const pages = allObs
    .map(
      (o) =>
        `PAGE: "${o.pageTitle}" (${o.pageUrl})
  Issues: ${o.issues.join("; ")}
  Opportunities: ${o.opportunities.join("; ")}
  Heuristics: usability=${o.heuristicNotes.usability}, clarity=${o.heuristicNotes.clarity}, friction=${o.heuristicNotes.friction}, trust=${o.heuristicNotes.trust}, style=${o.heuristicNotes.style}`,
    )
    .join("\n\n");

  const patterns =
    allPatterns.length > 0
      ? `\n\nCROSS-PAGE PATTERNS:\n${allPatterns.map((p) => `- ${p}`).join("\n")}`
      : "";
  const quickWins =
    allQuickWins.length > 0
      ? `\n\nQUICK WINS:\n${allQuickWins.map((w) => `- ${w}`).join("\n")}`
      : "";

  return `${allObs.length} pages analyzed:\n${pages}${patterns}${quickWins}`;
}

// ── Analysis-result fallback text (when no batch observations exist) ──

/**
 * Build a text summary from an AnalysisResult for use in text-only roadmap prompts.
 * This is the fallback when no Phase 1 observations were stored (e.g. ≤10 screenshots
 * went through single-call analysis).
 */
export function buildAnalysisContextText(analysisResult: AnalysisResult): string {
  const lines: string[] = [];

  if (analysisResult.overallAssessment) {
    lines.push(`OVERALL ASSESSMENT:\n${analysisResult.overallAssessment}`);
  }

  const ideas = analysisResult.testIdeas ?? [];
  if (ideas.length > 0) {
    lines.push(`\nTEST IDEAS (${ideas.length} total):`);
    for (const idea of ideas) {
      lines.push(
        `- "${idea.name}" [${idea.impact} impact / ${idea.effort} effort]\n` +
          `  Hypothesis: ${idea.hypothesis}\n` +
          `  Rationale: ${idea.rationale}\n` +
          `  Est. uplift: ${idea.estimatedConversionUplift}, revenue: ${idea.estimatedRevenueImpact}`,
      );
    }
  }

  return lines.join("\n");
}

// ── Manifest summary builder ──

export interface ManifestPageSummary {
  readonly seq: number;
  readonly url: string;
  readonly title: string;
  readonly pageRole: string;
}

function buildManifestSummaryText(pages: readonly ManifestPageSummary[]): string {
  const lines = pages.map(
    (p) => `  [${p.seq}] ${p.pageRole} — "${p.title}" (${p.url})`,
  );
  return `FULL FUNNEL OVERVIEW (${pages.length} pages total):\n${lines.join("\n")}`;
}

// ── Phase 1: Observe a single batch ──

async function observeBatch(
  client: Anthropic,
  imageParts: readonly ImagePart[],
  manifestSummary: string,
  batchIndex: number,
): Promise<BatchObservation> {
  const label = `batch-${batchIndex + 1}`;
  console.log(
    `[CRO:batch] Phase 1 ${label}: observing ${imageParts.length} screenshots...`,
  );
  const start = Date.now();

  const prompt = buildObservationPrompt(manifestSummary, imageParts.length);

  const result = await generateWithClaude(client, {
    model: MODELS.claudeHaiku,
    system: getPrompt("observation.system"),
    prompt,
    imageParts,
    maxTokens: 16384,
    schema: batchObservationSchema,
    schemaHint: OBSERVATION_SCHEMA_HINT,
    observability: { promptName: "observation.system", taskName: "visual-analysis" },
  });

  console.log(
    `[CRO:batch] Phase 1 ${label}: done in ${Date.now() - start}ms — ` +
      `observations=${result.pageObservations.length}, ` +
      `crossPagePatterns=${result.crossPagePatterns.length}, ` +
      `quickWins=${result.quickWins.length}`,
  );

  return result;
}

// ── Phase 2: Synthesize test ideas from observations ──

export interface SynthesizeOptions {
  /** The analysis Zod schema (same one used in the single-call path). */
  readonly schema: z.ZodType<AnalysisResult>;
  /** JSON hint for the analysis schema. */
  readonly schemaHint: string;
  /** Business context prompt text (objective, traffic, liked ideas, etc.). */
  readonly businessContext: string;
  /** Optional normalizer for response shape mismatches. */
  readonly normalize?: (parsed: Record<string, unknown>) => Record<string, unknown>;
}

async function synthesizeTestIdeas(
  client: Anthropic,
  observations: readonly BatchObservation[],
  opts: SynthesizeOptions,
): Promise<AnalysisResult> {
  console.log(
    `[CRO:batch] Phase 2: synthesizing from ${observations.length} batch observations...`,
  );
  const start = Date.now();

  const prompt = buildSynthesisPrompt(observations, opts.businessContext);

  const result = await generateWithClaude(client, {
    model: MODELS.claudeHaiku,
    geminiModel: MODELS.geminiIdeaGen,
    system: getPrompt("synthesis.system"),
    prompt,
    imageParts: [], // text-only — no images needed
    maxTokens: 8192,
    schema: opts.schema,
    schemaHint: opts.schemaHint,
    normalize: opts.normalize,
    observability: { promptName: "synthesis.system", taskName: "test-synthesizer" },
  });

  console.log(
    `[CRO:batch] Phase 2: done in ${Date.now() - start}ms — ` +
      `testIdeas=${result.testIdeas?.length ?? 0}`,
  );

  return result;
}

// ── Orchestrator ──

export interface BatchAnalysisOptions {
  /** All image parts from the crawl. */
  readonly imageParts: readonly ImagePart[];
  /** Page summaries from the manifest (seq, url, title, pageRole). */
  readonly manifestPages: readonly ManifestPageSummary[];
  /** Business context prompt (from buildPromptText). */
  readonly businessContext: string;
  /** Analysis Zod schema. */
  readonly schema: z.ZodType<AnalysisResult>;
  /** JSON hint for the schema. */
  readonly schemaHint: string;
  /** Max screenshots per batch. Default: DEFAULT_BATCH_SIZE. */
  readonly batchSize?: number;
  /** Optional normalizer for response shape mismatches. */
  readonly normalize?: (parsed: Record<string, unknown>) => Record<string, unknown>;
}

export interface BatchedAnalysisResult {
  readonly result: AnalysisResult;
  /** Phase 1 observations — persisted so the roadmap can reuse them (text-only). */
  readonly observations: readonly BatchObservation[];
}

export async function runBatchedAnalysis(
  client: Anthropic,
  opts: BatchAnalysisOptions,
): Promise<BatchedAnalysisResult> {
  const batchSize = opts.batchSize ?? DEFAULT_BATCH_SIZE;
  const totalImages = opts.imageParts.length;
  const numBatches = Math.ceil(totalImages / batchSize);

  console.log(
    `[CRO:batch] Starting batched analysis: ${totalImages} images → ` +
      `${numBatches} batches of ≤${batchSize}`,
  );
  const pipelineStart = Date.now();

  // Build the manifest summary once (shared by all batches)
  const manifestSummary = buildManifestSummaryText(opts.manifestPages);

  // ── Phase 1: bounded-parallel observe ──
  // pLimit takes task factories (() => Promise<T>), not promises, so
  // each batch is wrapped in a thunk. Order is preserved.
  const batchTasks: (() => Promise<BatchObservation>)[] = [];
  for (let i = 0; i < numBatches; i++) {
    const start = i * batchSize;
    const batchImages = opts.imageParts.slice(start, start + batchSize);
    batchTasks.push(() =>
      observeBatch(client, batchImages, manifestSummary, i),
    );
  }

  const observations = await pLimit(PHASE1_CONCURRENCY, batchTasks);
  const phase1Ms = Date.now() - pipelineStart;
  const totalObservations = observations.reduce(
    (sum, o) => sum + o.pageObservations.length,
    0,
  );
  console.log(
    `[CRO:batch] Phase 1 complete: ${totalObservations} page observations ` +
      `from ${numBatches} batches in ${phase1Ms}ms`,
  );

  // ── Phase 2: synthesize ──
  const result = await synthesizeTestIdeas(client, observations, {
    schema: opts.schema,
    schemaHint: opts.schemaHint,
    businessContext: opts.businessContext,
    normalize: opts.normalize,
  });

  console.log(
    `[CRO:batch] Pipeline complete: totalTime=${Date.now() - pipelineStart}ms ` +
      `(phase1=${phase1Ms}ms, phase2=${Date.now() - pipelineStart - phase1Ms}ms)`,
  );

  return { result, observations };
}
