/**
 * Analysis service — runs CRO screenshot analysis via Claude (preferred) or Gemini (fallback).
 */

import type { GoogleGenAI } from "@google/genai";
import type Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import {
  withRetry,
  analysisResponseSchema,
} from "../shared/gemini.js";
import { ANALYSIS_SYSTEM_INSTRUCTION } from "../shared/prompts.js";
import { addSlugsToTestIdeas, parseRangeToNumber } from "../shared/utils.js";
import { feedbackRepo, analysisRepo, type Db } from "../shared/db.js";
import { fetchImageAsBase64 } from "../shared/image-utils.js";
import { loadCrawlScreenshots } from "../shared/screenshot-loader.js";
import { generateWithClaude } from "../shared/claude-cro.js";
import {
  runBatchedAnalysis,
  DEFAULT_BATCH_SIZE,
  type ManifestPageSummary,
  type BatchObservation,
} from "../shared/batch-analysis.js";
import { MODELS } from "../../config.js";
import type { AnalysisOptions, AnalysisResult, CroProvider, ImagePart } from "../shared/types.js";

/** Internal result that may carry observations from batched analysis. */
interface InternalAnalysisResult {
  readonly analysis: AnalysisResult;
  readonly observations?: readonly BatchObservation[];
}

/** Coerce "high" → "High", "LOW" → "Low", etc. Falls back to "Medium" if unrecognised. */
const impactEnum = z.string().transform((v) => {
  const cap = v.charAt(0).toUpperCase() + v.slice(1).toLowerCase();
  return (["High", "Medium", "Low"].includes(cap) ? cap : "Medium") as "High" | "Medium" | "Low";
});

export const analysisZodSchema = z.object({
  id: z.string(),
  overallAssessment: z.string(),
  testIdeas: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      hypothesis: z.string(),
      impact: impactEnum,
      effort: impactEnum,
      rationale: z.string(),
      estimatedConversionUplift: z.string().optional().default(""),
      estimatedRevenueImpact: z.string().optional().default(""),
    }).passthrough(),
  ),
  criticalFixes: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      description: z.string(),
      impact: impactEnum,
      affectedArea: z.string(),
    }),
  ).optional().default([]),
}).passthrough();

/**
 * Normalize common Claude response shape mismatches for analysis results.
 *
 * Handles:
 *  - `{ analysis: {...}, test_ideas: [...] }` wrapper pattern
 *  - snake_case → camelCase field mapping (test_ideas → testIdeas)
 *  - Field name aliases (expected_impact → impact, ease_of_implementation → effort, etc.)
 *  - Missing `name` field (derived from id)
 *  - headline/summary → overallAssessment
 */
export function normalizeAnalysisResponse(parsed: Record<string, unknown>): Record<string, unknown> {
  // Unwrap { analysis: {...}, test_ideas: [...] } or { analysis: {...}, testIdeas: [...] }
  const inner = (
    typeof parsed.analysis === "object" && parsed.analysis !== null
      ? parsed.analysis
      : parsed
  ) as Record<string, unknown>;

  const rawTests = (
    parsed.test_ideas ?? parsed.testIdeas ??
    inner.test_ideas ?? inner.testIdeas ??
    []
  ) as Record<string, unknown>[];

  // Map overallAssessment from known aliases
  const overallAssessment = (
    inner.overallAssessment ??
    inner.overall_assessment ??
    (inner.headline && inner.summary ? `${inner.headline}\n\n${inner.summary}` : null) ??
    inner.summary ??
    inner.headline ??
    ""
  ) as string;

  // Normalize individual test ideas
  const testIdeas = rawTests.map((t) => {
    const id = (t.id ?? "") as string;
    const name = (
      t.name ??
      // Derive name from id: "test-hero-outcome-001" → "Hero Outcome"
      (id.replace(/^test-/, "").replace(/-\d+$/, "").split("-").map(
        (w) => w.charAt(0).toUpperCase() + w.slice(1),
      ).join(" ") || "Unnamed Test")
    ) as string;
    return {
      ...t,
      id,
      name,
      hypothesis: t.hypothesis ?? "",
      impact: t.impact ?? t.expected_impact ?? "Medium",
      effort: t.effort ?? t.ease_of_implementation ?? "Medium",
      rationale: t.rationale ?? t.expected_impact_rationale ?? t.ease_of_implementation_rationale ?? "",
      estimatedConversionUplift: t.estimatedConversionUplift ?? t.estimated_conversion_uplift ?? "",
      estimatedRevenueImpact: t.estimatedRevenueImpact ?? t.estimated_revenue_impact ?? "",
    };
  });

  // Normalize critical fixes
  const rawFixes = (
    parsed.critical_fixes ?? parsed.criticalFixes ??
    inner.critical_fixes ?? inner.criticalFixes ??
    []
  ) as Record<string, unknown>[];

  const criticalFixes = rawFixes.map((f) => ({
    ...f,
    id: (f.id ?? "") as string,
    name: (f.name ?? "") as string,
    description: (f.description ?? "") as string,
    impact: f.impact ?? "Medium",
    affectedArea: (f.affectedArea ?? f.affected_area ?? "") as string,
  }));

  return {
    ...inner,
    id: inner.id ?? parsed.id ?? "",
    overallAssessment,
    testIdeas,
    criticalFixes,
  };
}

export const ANALYSIS_SCHEMA_HINT = `{
  "id": "string (unique identifier)",
  "overallAssessment": "string. Plain text with EXACTLY 4 parts separated by \\n\\n. PART 1: one-sentence headline verdict (< 25 words, contains a clear positive/negative signal word). PART 2: short intro label ending with a colon, immediately followed by (1) (2) (3)... numbered findings (3–6 items, lowercase after each number, comma-separated, final item ends with a period). PART 3: 1–2 diagnosis sentences interpreting the combined effect of the findings. PART 4: 1–2 priority-action sentences starting with \\"Fixing\\", \\"Addressing\\", or \\"Prioritizing\\". 150–250 words total. Never use markdown, headers, or bullet characters — use exactly the (1) numbering style.",
  "testIdeas": [
    {
      "id": "string (unique identifier)",
      "name": "string (short test name)",
      "hypothesis": "string",
      "impact": "High | Medium | Low",
      "effort": "High | Medium | Low",
      "rationale": "string (one-sentence rationale)",
      "estimatedConversionUplift": "string (e.g. +5% relative uplift)",
      "estimatedRevenueImpact": "string (estimated monthly revenue increase)"
    }
  ],
  "criticalFixes": [
    {
      "id": "string (unique identifier, e.g. fix-001)",
      "name": "string (short fix name)",
      "description": "string (what is wrong and what to do)",
      "impact": "High | Medium | Low",
      "affectedArea": "string (e.g. Checkout page, Hero section)"
    }
  ]
}`;

export interface AnalysisService {
  analyzeImages(opts: AnalysisOptions): Promise<AnalysisResult>;
  analyzeUrls(opts: {
    imageUrls: string[];
    prompt?: string;
    objective?: string;
    trafficVolume?: string;
    monthlyTransactions?: string;
    conversionRate?: string;
  }): Promise<AnalysisResult & { analysisId: string; shareUrl: string }>;
  analyzeCrawl(opts: {
    runId: string;
    prompt?: string;
    objective?: string;
    trafficVolume?: string;
    monthlyTransactions?: string;
    conversionRate?: string;
  }): Promise<AnalysisResult & { analysisId: string; shareUrl: string }>;
  getAnalysis(id: string): Promise<AnalysisResult | null>;
}

export function createAnalysisService(
  ai: GoogleGenAI,
  db: Db,
  appUrl: string,
  anthropic?: Anthropic,
  provider?: CroProvider,
): AnalysisService {
  const resolvedProvider = provider ?? (anthropic ? "claude" : "gemini");

  function buildPromptText(options: AnalysisOptions, likedContext: string): string {
    const objectiveContext = options.objective
      ? `\n\nUSER'S PRIMARY OBJECTIVE: ${options.objective}. Prioritize recommendations that align with this goal.`
      : "";
    const trafficContext = options.trafficVolume
      ? `\n\nMONTHLY TRAFFIC VOLUME: ${options.trafficVolume} sessions. Adjust the complexity, quantity, and statistical significance requirements of your test ideas accordingly (e.g., suggest more radical changes for low traffic, or more frequent/granular refinements for high traffic).`
      : "";
    const transactionContext = options.monthlyTransactions
      ? `\n\nMONTHLY TRANSACTIONS: ${options.monthlyTransactions}. This provides context on the current scale of conversions.`
      : "";
    const crContext = options.conversionRate
      ? `\n\nCURRENT BASELINE CONVERSION RATE: ${options.conversionRate}. Use this as context when estimating potential uplift and prioritizing tests.`
      : "";

    const trafficNum = parseRangeToNumber(options.trafficVolume ?? "");
    const transNum = parseRangeToNumber(options.monthlyTransactions ?? "");
    let baselineCR = 0;
    if (trafficNum > 0 && transNum > 0) {
      baselineCR = (transNum / trafficNum) * 100;
    }

    const calculationContext =
      baselineCR > 0
        ? `\n\nCALCULATED BASELINE METRICS:
- Estimated Monthly Traffic: ${trafficNum.toLocaleString()}
- Estimated Monthly Transactions: ${transNum.toLocaleString()}
- Calculated Baseline Conversion Rate: ${baselineCR.toFixed(2)}%

Use these metrics to calculate the 'estimatedConversionUplift' and 'estimatedRevenueImpact' for each test.
For 'estimatedRevenueImpact', assume an average order value (AOV) if not provided, or simply describe the relative scale of the impact.
Example: If a test provides a +10% relative uplift on a 2% CR, the new CR is 2.2%. Revenue impact = (0.2% * Traffic) * AOV.
Provide these as strings in the 'estimatedConversionUplift' and 'estimatedRevenueImpact' fields.`
        : "";

    return (
      (options.prompt ??
        "Analyze these screenshots. Give me a quick assessment and exactly 5 high-impact A/B tests. Keep it Slack-concise.") +
      likedContext +
      objectiveContext +
      trafficContext +
      transactionContext +
      crContext +
      calculationContext
    );
  }

  async function runAnalysisWithClaude(
    options: AnalysisOptions,
    promptText: string,
    manifestPages?: readonly ManifestPageSummary[],
  ): Promise<InternalAnalysisResult> {
    // Use batched path for large crawls with manifest data
    if (
      manifestPages &&
      manifestPages.length > 0 &&
      options.imageParts.length > DEFAULT_BATCH_SIZE
    ) {
      console.log(
        `>>> STARTING BATCHED AI ANALYSIS with provider: claude-haiku ` +
          `(${options.imageParts.length} images > ${DEFAULT_BATCH_SIZE} threshold)`,
      );
      const startTime = Date.now();

      const { result, observations } = await runBatchedAnalysis(anthropic!, {
        imageParts: options.imageParts,
        manifestPages,
        businessContext: promptText,
        schema: analysisZodSchema,
        schemaHint: ANALYSIS_SCHEMA_HINT,
        gemini: ai,
        geminiResponseSchema: analysisResponseSchema,
        normalize: normalizeAnalysisResponse,
      });

      const duration = Date.now() - startTime;
      console.log(`>>> BATCHED AI ANALYSIS COMPLETED (claude-haiku) in ${duration}ms`);

      const analysis = { ...result, testIdeas: addSlugsToTestIdeas(result.testIdeas) } as AnalysisResult;
      return { analysis, observations };
    }

    // Single-call path for small crawls or URL-based analysis
    console.log(">>> STARTING AI ANALYSIS with provider: claude-haiku");
    const startTime = Date.now();

    const result = await generateWithClaude(anthropic!, {
      model: MODELS.claudeHaiku,
      system: options.systemInstruction ?? ANALYSIS_SYSTEM_INSTRUCTION,
      prompt: promptText,
      imageParts: options.imageParts,
      maxTokens: 8192,
      schema: analysisZodSchema,
      schemaHint: ANALYSIS_SCHEMA_HINT,
      gemini: ai,
      geminiResponseSchema: analysisResponseSchema,
      normalize: normalizeAnalysisResponse,
    });

    const duration = Date.now() - startTime;
    console.log(`>>> AI ANALYSIS COMPLETED (claude-haiku) in ${duration}ms`);

    const analysis = { ...result, testIdeas: addSlugsToTestIdeas(result.testIdeas) } as AnalysisResult;
    return { analysis };
  }

  async function runAnalysisWithGemini(
    options: AnalysisOptions,
    promptText: string,
  ): Promise<AnalysisResult> {
    console.log(
      `>>> STARTING AI ANALYSIS with model: ${MODELS.geminiFlash}`,
    );
    const startTime = Date.now();

    const response = await withRetry(() =>
      ai.models.generateContent({
        model: MODELS.geminiFlash,
        contents: [
          {
            parts: [
              ...(options.imageParts as ImagePart[]),
              { text: promptText },
            ],
          },
        ],
        config: {
          systemInstruction:
            options.systemInstruction ?? ANALYSIS_SYSTEM_INSTRUCTION,
          responseMimeType: "application/json",
          responseSchema: analysisResponseSchema,
        },
      }),
    );

    const duration = Date.now() - startTime;
    console.log(`>>> AI ANALYSIS COMPLETED (gemini) in ${duration}ms`);

    const text = response.text;
    if (!text) {
      throw new Error(
        "The AI failed to generate the analysis. Please try again.",
      );
    }

    const parsed = JSON.parse(text) as AnalysisResult;
    return { ...parsed, testIdeas: addSlugsToTestIdeas(parsed.testIdeas) };
  }

  async function runAnalysis(
    options: AnalysisOptions,
    manifestPages?: readonly ManifestPageSummary[],
  ): Promise<InternalAnalysisResult> {
    const totalStart = Date.now();
    console.log(
      `[CRO:analysis] Starting analysis — provider=${resolvedProvider}, ` +
        `images=${options.imageParts.length}, hasObjective=${!!options.objective}, ` +
        `hasTraffic=${!!options.trafficVolume}, hasTxns=${!!options.monthlyTransactions}, ` +
        `manifestPages=${manifestPages?.length ?? 0}`,
    );

    // Fetch "liked" ideas from the database to "learn" from them
    let likedContext = "";
    try {
      const likedRows = await feedbackRepo.getLikedRecent(db);
      console.log(`[CRO:analysis] Loaded ${likedRows.length} liked ideas from DB for context`);
      if (likedRows.length > 0) {
        likedContext =
          "\n\nCONTEXT: Here are some A/B test ideas the user previously LIKED. Use these to understand the style and depth of recommendations they prefer:\n" +
          likedRows.map((r) => `- ${r.test_name}: ${r.hypothesis}`).join("\n");
      }
    } catch (dbErr) {
      console.error("[CRO:analysis] Failed to fetch liked context:", dbErr);
    }

    const promptText = buildPromptText(options, likedContext);
    console.log(`[CRO:analysis] Built prompt: ${promptText.length} chars`);

    // Gemini first (fast, single-call, sees all images), Claude Haiku fallback
    try {
      const result = await runAnalysisWithGemini(options, promptText);
      console.log(
        `[CRO:analysis] Complete — provider=gemini, testIdeas=${result.testIdeas.length}, ` +
          `totalTime=${Date.now() - totalStart}ms`,
      );
      return { analysis: result };
    } catch (err) {
      console.error(
        "[CRO:analysis] Gemini analysis failed, falling back to Claude Haiku:",
        err instanceof Error ? err.message : err,
      );
    }

    if (anthropic) {
      const internal = await runAnalysisWithClaude(options, promptText, manifestPages);
      console.log(
        `[CRO:analysis] Complete — provider=claude-haiku, testIdeas=${internal.analysis.testIdeas.length}, ` +
          `observations=${internal.observations?.length ?? 0}, totalTime=${Date.now() - totalStart}ms`,
      );
      return internal;
    }

    throw new Error("Gemini analysis failed and no Anthropic client available for fallback");
  }

  return {
    async analyzeImages(opts) {
      const { analysis } = await runAnalysis(opts);
      return analysis;
    },

    async analyzeUrls(opts) {
      console.log(`Processing ${opts.imageUrls.length} image URLs...`);
      const processedImages = await Promise.all(
        opts.imageUrls.map((url) => fetchImageAsBase64(url)),
      );

      const imageParts: ImagePart[] = processedImages.map((img) => ({
        inlineData: { mimeType: img.mimeType, data: img.data },
      }));

      const { analysis: result } = await runAnalysis({
        imageParts,
        prompt: opts.prompt,
        objective: opts.objective,
        trafficVolume: opts.trafficVolume,
        monthlyTransactions: opts.monthlyTransactions,
        conversionRate: opts.conversionRate,
      });

      const analysisId = Math.random().toString(36).substring(2, 15);
      const storedData = JSON.stringify({ result, imageUrls: opts.imageUrls });
      await analysisRepo.save(db, analysisId, storedData);

      const shareUrl = `${appUrl}/?analysis=${analysisId}`;
      return { ...result, analysisId, shareUrl };
    },

    async analyzeCrawl(opts) {
      console.log(`[CRO:analysis:crawl] Loading crawl screenshots for runId=${opts.runId}`);
      const loadStart = Date.now();
      const crawlData = await loadCrawlScreenshots(opts.runId);
      if (!crawlData) {
        throw Object.assign(
          new Error(`Crawl data not found for runId: ${opts.runId}`),
          { statusCode: 404 },
        );
      }
      console.log(
        `[CRO:analysis:crawl] Loaded ${crawlData.fullPageImageParts.length} full-page screenshots, ` +
          `${Object.keys(crawlData.manifest.sectionIndex).length} sections in ${Date.now() - loadStart}ms`,
      );

      // Extract manifest page summaries for batched analysis
      const manifestPages: ManifestPageSummary[] = crawlData.manifest.pages.map((p) => ({
        seq: p.seq,
        url: p.url,
        title: p.title,
        pageRole: p.pageRole,
      }));

      const { analysis: result, observations } = await runAnalysis(
        {
          imageParts: crawlData.fullPageImageParts as ImagePart[],
          prompt: opts.prompt,
          objective: opts.objective,
          trafficVolume: opts.trafficVolume,
          monthlyTransactions: opts.monthlyTransactions,
          conversionRate: opts.conversionRate,
        },
        manifestPages,
      );

      const analysisId = Math.random().toString(36).substring(2, 15);
      const sectionIndex = Object.values(crawlData.manifest.sectionIndex);
      const storedData = JSON.stringify({
        result,
        runId: opts.runId,
        sectionIndex,
        // Persist observations so the roadmap can reuse them (text-only, no images)
        ...(observations ? { observations } : {}),
      });
      await analysisRepo.save(db, analysisId, storedData);
      console.log(
        `[CRO:analysis:crawl] Saved analysisId=${analysisId}, sectionIndex entries=${sectionIndex.length}, ` +
          `observations=${observations?.length ?? 0} batches`,
      );

      const shareUrl = `${appUrl}/?analysis=${analysisId}`;
      return { ...result, analysisId, shareUrl };
    },

    async getAnalysis(id) {
      const raw = await analysisRepo.getById(db, id);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return parsed.result ?? parsed;
    },
  };
}
