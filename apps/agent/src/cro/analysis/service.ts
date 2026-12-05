/**
 * Analysis service — runs CRO screenshot analysis via Claude.
 *
 * Migrated from Gemini-first / Claude-fallback to Claude-only as part of
 * the Gemini exit. All roads — single-call (≤30 images) and batched
 * (>30 images) — go through generateWithClaude / runBatchedAnalysis.
 */

import type Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import { MODELS } from '../../config.js';
import {
  type BatchObservation,
  DEFAULT_BATCH_SIZE,
  type ManifestPageSummary,
  runBatchedAnalysis,
} from '../shared/batch-analysis.js';
import { generateWithClaude } from '../shared/claude-cro.js';
import { type Db, analysisRepo, feedbackRepo } from '../shared/db.js';
import { fetchImageAsBase64 } from '../shared/image-utils.js';
import { ANALYSIS_SYSTEM_INSTRUCTION } from '../shared/prompts.js';
import { loadCrawlScreenshots } from '../shared/screenshot-loader.js';
import type { AnalysisOptions, AnalysisResult, ImagePart } from '../shared/types.js';
import { addSlugsToTestIdeas, parseRangeToNumber } from '../shared/utils.js';

/** Internal result that may carry observations from batched analysis. */
interface InternalAnalysisResult {
  readonly analysis: AnalysisResult;
  readonly observations?: readonly BatchObservation[];
}

/** Coerce "high" → "High", "LOW" → "Low", etc. Falls back to "Medium" if unrecognised. */
const impactEnum = z.string().transform((v) => {
  const cap = v.charAt(0).toUpperCase() + v.slice(1).toLowerCase();
  return (['High', 'Medium', 'Low'].includes(cap) ? cap : 'Medium') as 'High' | 'Medium' | 'Low';
});

export const analysisZodSchema = z
  .object({
    id: z.string(),
    overallAssessment: z.string(),
    testIdeas: z.array(
      z
        .object({
          id: z.string(),
          name: z.string(),
          hypothesis: z.string(),
          impact: impactEnum,
          effort: impactEnum,
          rationale: z.string(),
          estimatedConversionUplift: z.string().optional().default(''),
          estimatedRevenueImpact: z.string().optional().default(''),
        })
        .passthrough(),
    ),
    criticalFixes: z
      .array(
        z.object({
          id: z.string(),
          name: z.string(),
          description: z.string(),
          impact: impactEnum,
          affectedArea: z.string(),
        }),
      )
      .optional()
      .default([]),
  })
  .passthrough();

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
export function normalizeAnalysisResponse(
  parsed: Record<string, unknown>,
): Record<string, unknown> {
  // Unwrap { analysis: {...}, test_ideas: [...] } or { analysis: {...}, testIdeas: [...] }
  const inner = (
    typeof parsed.analysis === 'object' && parsed.analysis !== null ? parsed.analysis : parsed
  ) as Record<string, unknown>;

  const rawTests = (parsed.test_ideas ??
    parsed.testIdeas ??
    inner.test_ideas ??
    inner.testIdeas ??
    []) as Record<string, unknown>[];

  // Map overallAssessment from known aliases
  const overallAssessment = (inner.overallAssessment ??
    inner.overall_assessment ??
    (inner.headline && inner.summary ? `${inner.headline}\n\n${inner.summary}` : null) ??
    inner.summary ??
    inner.headline ??
    '') as string;

  // Normalize individual test ideas
  const testIdeas = rawTests.map((t) => {
    const id = (t.id ?? '') as string;
    const name = (t.name ??
      // Derive name from id: "test-hero-outcome-001" → "Hero Outcome"
      (id
        .replace(/^test-/, '')
        .replace(/-\d+$/, '')
        .split('-')
        .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
        .join(' ') ||
        'Unnamed Test')) as string;
    return {
      ...t,
      id,
      name,
      hypothesis: t.hypothesis ?? '',
      impact: t.impact ?? t.expected_impact ?? 'Medium',
      effort: t.effort ?? t.ease_of_implementation ?? 'Medium',
      rationale:
        t.rationale ?? t.expected_impact_rationale ?? t.ease_of_implementation_rationale ?? '',
      estimatedConversionUplift: t.estimatedConversionUplift ?? t.estimated_conversion_uplift ?? '',
      estimatedRevenueImpact: t.estimatedRevenueImpact ?? t.estimated_revenue_impact ?? '',
    };
  });

  // Normalize critical fixes
  const rawFixes = (parsed.critical_fixes ??
    parsed.criticalFixes ??
    inner.critical_fixes ??
    inner.criticalFixes ??
    []) as Record<string, unknown>[];

  const criticalFixes = rawFixes.map((f) => ({
    ...f,
    id: (f.id ?? '') as string,
    name: (f.name ?? '') as string,
    description: (f.description ?? '') as string,
    impact: f.impact ?? 'Medium',
    affectedArea: (f.affectedArea ?? f.affected_area ?? '') as string,
  }));

  return {
    ...inner,
    id: inner.id ?? parsed.id ?? '',
    overallAssessment,
    testIdeas,
    criticalFixes,
  };
}

export const ANALYSIS_SCHEMA_HINT = `{
  "id": "string (unique identifier)",
  "overallAssessment": "string. Plain text, 150–250 words, exactly 4 parts separated by \\n\\n. PART 1: one-sentence headline verdict (<25 words, self-contained, contains a clear positive or negative signal but stays measured — e.g. 'has strong foundations but is losing users at three fixable points', NOT 'is hemorrhaging conversions'). PART 2: short intro label ending with ':' followed by 3–6 numbered findings as '(1) issue, (2) issue, (3) issue.' (lowercase after each number, comma-separated, final item ends with a period). Each finding is a concise noun phrase that names the issue specifically + ends with the business impact (e.g. '...limiting mid-funnel completion'). PART 3: 1–2 diagnosis sentences interpreting the combined effect — the 'so what', not a repetition of the list. PART 4: 1–2 priority-action sentences starting with 'Fixing', 'Addressing', or 'Prioritizing' that name the specific change AND the expected outcome (e.g. 'Shortening the quiz to 8–10 questions and adding a progress bar is the single highest-impact change — expect material improvement in mid-funnel completion'). TONE: senior CRO practitioner giving candid peer feedback, not an auditor delivering a client verdict. Use measured language ('creating friction', 'reducing trust', 'limiting AOV'); avoid alarmist words ('hemorrhaging', 'destroying', 'killing', 'punishing'). Issues are named clearly + constructively, with a fix direction implied. Never use markdown, headers, or extra line breaks inside the string — only \\n\\n between the 4 parts.",
  "testIdeas": [
    {
      "id": "string (unique identifier)",
      "name": "string (short test name)",
      "hypothesis": "string",
      "impact": "High | Medium | Low",
      "effort": "High | Medium | Low",
      "rationale": "string (one-sentence rationale)",
      "estimatedConversionUplift": "concise phrase, max 30 chars (e.g. '+3–6% CR')",
      "estimatedRevenueImpact": "concise phrase, max 40 chars (e.g. '+$2–5K MRR' or '+5–8% revenue lift'). No prose paragraphs."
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
  anthropic: Anthropic,
  db: Db,
  appUrl: string,
): AnalysisService {
  function buildPromptText(options: AnalysisOptions, likedContext: string): string {
    const objectiveContext = options.objective
      ? `\n\nUSER'S PRIMARY OBJECTIVE: ${options.objective}. Prioritize recommendations that align with this goal.`
      : '';
    const trafficContext = options.trafficVolume
      ? `\n\nMONTHLY TRAFFIC VOLUME: ${options.trafficVolume} sessions. Adjust the complexity, quantity, and statistical significance requirements of your test ideas accordingly (e.g., suggest more radical changes for low traffic, or more frequent/granular refinements for high traffic).`
      : '';
    const transactionContext = options.monthlyTransactions
      ? `\n\nMONTHLY TRANSACTIONS: ${options.monthlyTransactions}. This provides context on the current scale of conversions.`
      : '';
    const crContext = options.conversionRate
      ? `\n\nCURRENT BASELINE CONVERSION RATE: ${options.conversionRate}. Use this as context when estimating potential uplift and prioritizing tests.`
      : '';

    const trafficNum = parseRangeToNumber(options.trafficVolume ?? '');
    const transNum = parseRangeToNumber(options.monthlyTransactions ?? '');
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
        : '';

    return (
      (options.prompt ??
        'Analyze these screenshots. Give me a quick assessment and exactly 5 high-impact A/B tests. Keep it Slack-concise.') +
      likedContext +
      objectiveContext +
      trafficContext +
      transactionContext +
      crContext +
      calculationContext
    );
  }

  async function runAnalysis(
    options: AnalysisOptions,
    manifestPages?: readonly ManifestPageSummary[],
  ): Promise<InternalAnalysisResult> {
    const totalStart = Date.now();
    console.log(
      `[CRO:analysis] Starting Claude analysis — ` +
        `images=${options.imageParts.length}, hasObjective=${!!options.objective}, ` +
        `hasTraffic=${!!options.trafficVolume}, hasTxns=${!!options.monthlyTransactions}, ` +
        `manifestPages=${manifestPages?.length ?? 0}`,
    );

    // Fetch "liked" ideas from the database to "learn" from them.
    let likedContext = '';
    try {
      const likedRows = await feedbackRepo.getLikedRecent(db);
      console.log(`[CRO:analysis] Loaded ${likedRows.length} liked ideas from DB for context`);
      if (likedRows.length > 0) {
        likedContext =
          '\n\nCONTEXT: Here are some A/B test ideas the user previously LIKED. Use these to understand the style and depth of recommendations they prefer:\n' +
          likedRows.map((r) => `- ${r.test_name}: ${r.hypothesis}`).join('\n');
      }
    } catch (dbErr) {
      console.error('[CRO:analysis] Failed to fetch liked context:', dbErr);
    }

    const promptText = buildPromptText(options, likedContext);
    console.log(`[CRO:analysis] Built prompt: ${promptText.length} chars`);

    // Batched path for large crawls; single-call for small batches and URL/upload mode.
    if (
      manifestPages &&
      manifestPages.length > 0 &&
      options.imageParts.length > DEFAULT_BATCH_SIZE
    ) {
      const startTime = Date.now();
      const { result, observations } = await runBatchedAnalysis(anthropic, {
        imageParts: options.imageParts,
        manifestPages,
        businessContext: promptText,
        schema: analysisZodSchema,
        schemaHint: ANALYSIS_SCHEMA_HINT,
        normalize: normalizeAnalysisResponse,
      });
      const analysis = {
        ...result,
        testIdeas: addSlugsToTestIdeas(result.testIdeas),
      } as AnalysisResult;
      console.log(
        `[CRO:analysis] Complete (batched) — testIdeas=${analysis.testIdeas.length}, ` +
          `observations=${observations?.length ?? 0} batches, ` +
          `totalTime=${Date.now() - totalStart}ms (analysis ${Date.now() - startTime}ms)`,
      );
      return { analysis, observations };
    }

    const result = await generateWithClaude(anthropic, {
      model: MODELS.claudeHaiku,
      system: options.systemInstruction ?? ANALYSIS_SYSTEM_INSTRUCTION,
      prompt: promptText,
      imageParts: options.imageParts,
      maxTokens: 8192,
      schema: analysisZodSchema,
      schemaHint: ANALYSIS_SCHEMA_HINT,
      normalize: normalizeAnalysisResponse,
    });

    const analysis = {
      ...result,
      testIdeas: addSlugsToTestIdeas(result.testIdeas),
    } as AnalysisResult;
    console.log(
      `[CRO:analysis] Complete (single-call) — testIdeas=${analysis.testIdeas.length}, ` +
        `totalTime=${Date.now() - totalStart}ms`,
    );
    return { analysis };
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
        throw Object.assign(new Error(`Crawl data not found for runId: ${opts.runId}`), {
          statusCode: 404,
        });
      }
      console.log(
        `[CRO:analysis:crawl] Loaded ${crawlData.fullPageImageParts.length} full-page screenshots, ` +
          `${Object.keys(crawlData.manifest.sectionIndex).length} sections in ${Date.now() - loadStart}ms`,
      );

      // Extract manifest page summaries for batched analysis.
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
