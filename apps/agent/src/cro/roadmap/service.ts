/**
 * Roadmap service — generates strategic CRO roadmaps via Claude (preferred) or Gemini (fallback).
 */

import type Anthropic from '@anthropic-ai/sdk';
import type { GoogleGenAI } from '@google/genai';
import { z } from 'zod';
import { generateWithGeminiVertex } from '../../ai/fallback-router.js';
import { MODELS } from '../../config.js';
import type { SectionIndexEntry } from '../../workflows/funnel-crawl/schemas.js';
import { buildAnalysisContextText, formatObservationsAsText } from '../shared/batch-analysis.js';
import { generateWithClaude } from '../shared/claude-cro.js';
import { type Db, analysisRepo, roadmapRepo } from '../shared/db.js';
import {
  type RoadmapPromptInputs,
  buildCompetitivePrompt,
  buildDecisionTreePrompt,
  buildInsightsPrompt,
  buildRoadmapPrompt,
} from '../shared/prompts.js';
import { validateRoadmapCompleteness } from '../shared/roadmap-validator.js';
import { loadImagePartsForRunId } from '../shared/screenshot-loader.js';
import { matchTestsToSections } from '../shared/section-matcher.js';
import type {
  ImagePart,
  RoadmapOptions,
  RoadmapResult,
  RoadmapVariation,
  TestIdea,
} from '../shared/types.js';
import { addSlugsToTestIdeas, generateSlug, parseRangeToNumber } from '../shared/utils.js';
import { computeVariationUrls, generateVariationsForMatches } from '../shared/variation-runner.js';

/**
 * Branch schema used by `decisionTreePartialSchema` — must accept BOTH the
 * legacy `interpretation` markdown blob (single-call Gemini fallback path)
 * AND the new structured `analysis` + `nextTest` shape that the per-node
 * Phase 2 path emits. All three are optional; the validator
 * (`roadmap-validator.ts`) enforces presence at the right path for the
 * right code path.
 */
const branchSchema = z
  .object({
    // recommendation: z.string(),  // disabled — re-enable when recommendation feature is needed
    interpretation: z.string().optional(),
    analysis: z
      .object({
        outcome: z.string(),
        summary: z.string(),
        insights: z.array(z.object({ title: z.string(), body: z.string() })).default([]),
        // Retired field — no longer requested from the model. Kept optional so
        // pre-existing audits that stored a conclusion still parse on read.
        conclusion: z.string().optional(),
      })
      .optional(),
    nextTest: z
      .object({
        bridge: z.string().optional(),
        testIdea: z.string(),
        hypothesis: z.string(),
        rationale: z.string(),
      })
      .optional(),
    nextNodeId: z.string(),
  })
  .passthrough();

const roadmapZodSchema = z
  .object({
    id: z.string(),
    summary: z.string(),
    totalRevenueImpact: z.string(),
    // Objective-driven metric tile. Optional: reports predating these fields must still parse.
    primaryMetricLabel: z.string().optional(),
    primaryMetricValue: z.string().optional(),
    rpvImprovement: z.string(),
    heuristicAnalysis: z.object({
      usability: z.string(),
      usabilityScore: z.number().default(5),
      clarity: z.string(),
      clarityScore: z.number().default(5),
      friction: z.string(),
      frictionScore: z.number().default(5),
      trust: z.string(),
      trustScore: z.number().default(5),
      style: z.string(),
      styleScore: z.number().default(5),
    }),
    designSystemInsights: z.string(),
    copywritingInsights: z.string(),
    businessModelAnalysis: z.string(),
    // Optional: reports generated before these fields existed must still parse.
    keyFinding: z.string().optional(),
    insightsSummary: z.string().optional(),
    holisticStrategy: z.array(
      z.object({
        id: z.string(),
        channel: z.string(),
        recommendation: z.string(),
      }),
    ),
    decisionTree: z.object({
      rootNodeId: z.string(),
      nodes: z.array(
        z.object({
          id: z.string(),
          name: z.string(),
          hypothesis: z.string(),
          impactScore: z.number().transform((n) => (n > 10 ? Math.round(n / 10) : n)),
          rationale: z.string(),
          estimatedConversionUplift: z.string(),
          estimatedRevenueImpact: z.string(),
          branches: z.object({
            win: branchSchema,
            loss: branchSchema,
            inconclusive: branchSchema,
          }),
        }),
      ),
    }),
    competitivePositioning: z.object({
      description: z.string(),
      competitors: z.array(
        z.object({
          id: z.string(),
          name: z.string(),
          // Competitor homepage. Optional-with-default rather than required:
          // web_search occasionally names a competitor it cannot resolve a
          // clean URL for, and failing the whole competitive block over a
          // missing link is far worse than an empty string.
          website: z.string().default(''),
          philosophy: z.string(),
          freeTier: z.string(),
          entryPaidPrice: z.string(),
          valueMetric: z.string(),
          enterpriseApproach: z.string(),
          keyStrength: z.string(),
          keyVulnerability: z.string(),
          scores: z.object({
            usability: z.number(),
            clarity: z.number(),
            friction: z.number(),
            trust: z.number(),
            style: z.number(),
          }),
        }),
      ),
      insight: z.string(),
    }),
  })
  .passthrough();

const ROADMAP_SYSTEM = `You are a world-class CRO Strategist and Business Consultant. You specialize in A/B testing roadmaps, conversion optimization, competitive analysis, and business growth strategy. Respond with structured JSON only.`;

// ── Partial schemas for parallel roadmap calls ──

export const decisionTreePartialSchema = z
  .object({
    id: z.string(),
    summary: z.string(),
    totalRevenueImpact: z.string(),
    // Objective-driven metric tile. Optional: reports predating these fields must still parse.
    primaryMetricLabel: z.string().optional(),
    primaryMetricValue: z.string().optional(),
    rpvImprovement: z.string(),
    decisionTree: z.object({
      rootNodeId: z.string(),
      nodes: z.array(
        z.object({
          id: z.string(),
          name: z.string(),
          hypothesis: z.string(),
          impactScore: z.number().transform((n) => (n > 10 ? Math.round(n / 10) : n)),
          rationale: z.string(),
          estimatedConversionUplift: z.string(),
          estimatedRevenueImpact: z.string(),
          targetPage: z.string().optional(),
          targetSectionRole: z.string().optional(),
          targetSectionHook: z.string().optional(),
          branches: z.object({
            win: branchSchema,
            loss: branchSchema,
            inconclusive: branchSchema,
          }),
        }),
      ),
    }),
    holisticStrategy: z.array(
      z.object({
        id: z.string(),
        channel: z.string(),
        recommendation: z.string(),
      }),
    ),
  })
  .passthrough();

export const insightsPartialSchema = z
  .object({
    heuristicAnalysis: z.object({
      usability: z.string(),
      usabilityScore: z.number().default(5),
      clarity: z.string(),
      clarityScore: z.number().default(5),
      friction: z.string(),
      frictionScore: z.number().default(5),
      trust: z.string(),
      trustScore: z.number().default(5),
      style: z.string(),
      styleScore: z.number().default(5),
    }),
    designSystemInsights: z.string(),
    copywritingInsights: z.string(),
    businessModelAnalysis: z.string(),
    // Optional: insight objects cached before these fields existed must still parse.
    keyFinding: z.string().optional(),
    insightsSummary: z.string().optional(),
  })
  .passthrough();

export const competitivePartialSchema = z
  .object({
    competitivePositioning: z.object({
      description: z.string(),
      competitors: z.array(
        z.object({
          id: z.string(),
          name: z.string(),
          // Competitor homepage. Optional-with-default rather than required:
          // web_search occasionally names a competitor it cannot resolve a
          // clean URL for, and failing the whole competitive block over a
          // missing link is far worse than an empty string.
          website: z.string().default(''),
          philosophy: z.string(),
          freeTier: z.string(),
          entryPaidPrice: z.string(),
          valueMetric: z.string(),
          enterpriseApproach: z.string(),
          keyStrength: z.string(),
          keyVulnerability: z.string(),
          scores: z.object({
            usability: z.number(),
            clarity: z.number(),
            friction: z.number(),
            trust: z.number(),
            style: z.number(),
          }),
        }),
      ),
      insight: z.string(),
    }),
  })
  .passthrough();

// ── Per-node schemas for 2-phase decision tree generation ──

/** Phase 1: Tree structure only — nodes without branch content. */
export const treeStructureSchema = z
  .object({
    id: z.string(),
    summary: z.string(),
    totalRevenueImpact: z.string(),
    // Objective-driven metric tile. Optional: reports predating these fields must still parse.
    primaryMetricLabel: z.string().optional(),
    primaryMetricValue: z.string().optional(),
    rpvImprovement: z.string(),
    decisionTree: z.object({
      rootNodeId: z.string(),
      nodes: z.array(
        z.object({
          id: z.string(),
          name: z.string(),
          hypothesis: z.string(),
          impactScore: z.number().transform((n) => (n > 10 ? Math.round(n / 10) : n)),
          rationale: z.string(),
          estimatedConversionUplift: z.string(),
          estimatedRevenueImpact: z.string(),
          targetPage: z.string().optional(),
          targetSectionRole: z.string().optional(),
          targetSectionHook: z.string().optional(),
          branches: z.object({
            win: z.object({ nextNodeId: z.string() }),
            loss: z.object({ nextNodeId: z.string() }),
            inconclusive: z.object({ nextNodeId: z.string() }),
          }),
        }),
      ),
    }),
    holisticStrategy: z.array(
      z.object({
        id: z.string(),
        channel: z.string(),
        recommendation: z.string(),
      }),
    ),
  })
  .passthrough();

/**
 * Per-insight schema inside a branch's analysis. Title is short and
 * scannable; body is a single paragraph.
 */
const branchInsightSchema = z.object({
  title: z.string(),
  body: z.string(),
});

/**
 * Branch content schema for per-node Phase 2 calls.
 *
 * Replaces the old single-string `interpretation` markdown blob with two
 * explicit, structured fields. The frontend reads these directly — no
 * regex parsing — so prose like "Pages 22 and 23. The hypothesis…" can
 * never be misread as a section header.
 *
 * Backward-compat: keeps `interpretation` as an optional fallback so
 * pre-migration audits already in flight can still validate.
 */
const branchContentSchema = z
  .object({
    analysis: z.object({
      outcome: z.string(),
      summary: z.string(),
      insights: z.array(branchInsightSchema).default([]),
      // Retired field — no longer requested from the model. Kept optional so
      // pre-existing audits that stored a conclusion still parse on read.
      conclusion: z.string().optional(),
    }),
    nextTest: z.object({
      bridge: z.string().optional(),
      testIdea: z.string(),
      hypothesis: z.string(),
      rationale: z.string(),
    }),
    /**
     * Multi-channel exploitation plan — restored from the POC roadmap
     * shape. Tells the operator how to take the test outcome (win or loss)
     * and apply it across email / paid / on-site / post-purchase. This is
     * the most operationally useful per-branch field — what colleagues
     * actually take to marketing & engineering. Optional during the
     * rollout so older audits without it still validate.
     */
    recommendation: z.string().optional(),
    // Legacy field — emitted by old audits, ignored by the new frontend path.
    interpretation: z.string().optional(),
  })
  .passthrough();

/** Phase 2: Branch content for a single node (3 outcomes, no nextNodeId). */
export const nodeBranchesSchema = z
  .object({
    win: branchContentSchema,
    loss: branchContentSchema,
    inconclusive: branchContentSchema,
  })
  .passthrough();

// ── Shared field descriptions ──
// These fields appear in three different schema hints. Defining the text once
// keeps them from drifting apart, which is how `summary` ended up as a bare
// "string" and started ignoring the Primary Objective.

/** Roadmap-level summary. Unconstrained, it drifts to whichever KPI the context mentions. */
const SUMMARY_FIELD_HINT =
  "2-3 sentences on what this roadmap targets, stated in the Primary Objective's own metric (increase-sales → sales / conversion rate; increase-aov → average order value; increase-ltv → lifetime value; lead-generation → lead volume; reduce-cart-abandonment → cart completion). NEVER name a KPI other than the Primary Objective's — an AOV summary on a conversion-rate audit is wrong.";

/** Business-level outcome. Money only, so it never duplicates the objective metric tile. */
const REVENUE_IMPACT_FIELD_HINT =
  "concise phrase, max 60 chars. MONEY ONLY (e.g. '+$10-25K MRR', '+€4-11K/mo') — except for a lead-generation objective, where lead volume replaces money ('+300-600 leads/mo'). Never a conversion-rate percentage: that goes in primaryMetricValue.";

const PRIMARY_METRIC_LABEL_FIELD_HINT =
  "tile label for the Primary Objective's own metric. Exactly one of: 'Conversion Rate Lift' (increase-sales), 'AOV Improvement' (increase-aov), 'Abandonment Reduction' (reduce-cart-abandonment), 'LTV Improvement' (increase-ltv), 'Cost per Lead' (lead-generation), 'RPV Improvement' (anything else). Verbatim.";

const PRIMARY_METRIC_VALUE_FIELD_HINT =
  "range + unit for the metric named in primaryMetricLabel (e.g. '+3-7% CR', '+€5-15 AOV', '-4-9 pp', '-15-30% CPL'). No prose.";

const RPV_FIELD_HINT =
  "legacy fallback field, still required. Concise phrase, max 60 chars (e.g. '+$0.40-0.90'). No prose paragraphs.";

export const TREE_STRUCTURE_SCHEMA_HINT = `{
  "id": "string",
  "summary": "${SUMMARY_FIELD_HINT}",
  "totalRevenueImpact": "${REVENUE_IMPACT_FIELD_HINT}",
  "primaryMetricLabel": "${PRIMARY_METRIC_LABEL_FIELD_HINT}",
  "primaryMetricValue": "${PRIMARY_METRIC_VALUE_FIELD_HINT}",
  "rpvImprovement": "${RPV_FIELD_HINT}",
  "decisionTree": {
    "rootNodeId": "string",
    "nodes": [
      {
        "id": "string", "name": "string", "hypothesis": "string",
        "impactScore": 0, "rationale": "string",
        "estimatedConversionUplift": "concise phrase, max 30 chars (e.g. '+3–6% CR')",
        "estimatedRevenueImpact": "concise phrase, max 40 chars (e.g. '+$2–5K MRR' or '+5–8% revenue lift')",
        "branches": {
          "win": { "nextNodeId": "string" },
          "loss": { "nextNodeId": "string" },
          "inconclusive": { "nextNodeId": "string" }
        }
      }
    ]
  },
  "holisticStrategy": [
    { "id": "string", "channel": "string", "recommendation": "string" }
  ]
}`;

/**
 * Schema hint shown to Claude alongside the prompt. Mirrors
 * `branchContentSchema` exactly. The structured shape eliminates the
 * markdown-parsing fragility that caused entire sections to vanish on
 * the frontend when prose contained "<digits>. <CapitalLetter>" patterns.
 */
export const NODE_BRANCHES_SCHEMA_HINT = `{
  "win": {
    "analysis": {
      "outcome": "Why It Would Win",
      "insights": [
        { "title": "Short psych/UX factor (3–6 words)", "body": "One paragraph explaining a specific behavioral / pricing / trust / friction mechanism that contributed. Reference the actual site." }
      ],
      "summary": "Written LAST, after the insights above. 40–60 words distilling those insights into the single most important reason this outcome happens. Name the specific page element or mechanism that drives it. Not a restatement of every insight — the one that matters."
    },
    "recommendation": "Multi-channel exploitation plan (250–350 words). How to take this test outcome and amplify it across the business. MUST be structured as numbered sections with bolded sub-headings: (1) Email Marketing — 2 specific tactics with concrete examples; (2) Paid Ads (Meta / Google) — 2 specific tactics; (3) On-Site & Product — 2 specific tactics; (4) Post-Purchase / Lifecycle — 1–2 tactics. Each tactic gets 2–3 sentences of technical detail.",
    "nextTest": {
      "bridge": "Optional one-sentence bridge connecting the analysis to the suggested next test.",
      "testIdea": "Concise test name (5–12 words).",
      "hypothesis": "If/Then statement (1–3 sentences) with concrete change + expected metric impact.",
      "rationale": "2–4 sentences explaining why this is the right next test given what we just learned."
    }
  },
  "loss": { "analysis": { "outcome": "Why It Would Lose", ... }, "recommendation": "...", "nextTest": { ... } },
  "inconclusive": { "analysis": { "outcome": "Why It Would Be Inconclusive", ... }, "recommendation": "...", "nextTest": { ... } }
}`;

// ── Schema hints (exported for reuse by agents) ──

export const ROADMAP_SCHEMA_HINT = `{
  "id": "string",
  "summary": "${SUMMARY_FIELD_HINT}",
  "totalRevenueImpact": "${REVENUE_IMPACT_FIELD_HINT}",
  "primaryMetricLabel": "${PRIMARY_METRIC_LABEL_FIELD_HINT}",
  "primaryMetricValue": "${PRIMARY_METRIC_VALUE_FIELD_HINT}",
  "rpvImprovement": "${RPV_FIELD_HINT}",
  "heuristicAnalysis": {
    "usability": "string", "usabilityScore": 0,
    "clarity": "string", "clarityScore": 0,
    "friction": "string", "frictionScore": 0,
    "trust": "string", "trustScore": 0,
    "style": "string", "styleScore": 0
  },
  "designSystemInsights": "string",
  "copywritingInsights": "string",
  "businessModelAnalysis": "string",
  "holisticStrategy": [
    { "id": "string", "channel": "string", "recommendation": "string" }
  ],
  "decisionTree": {
    "rootNodeId": "string",
    "nodes": [
      {
        "id": "string",
        "name": "string",
        "hypothesis": "string",
        "impactScore": 0,
        "rationale": "string",
        "estimatedConversionUplift": "concise phrase, max 30 chars (e.g. '+3–6% CR')",
        "estimatedRevenueImpact": "concise phrase, max 40 chars (e.g. '+$2–5K MRR' or '+5–8% revenue lift')",
        "branches": {
          "win": { "interpretation": "string", "nextNodeId": "string" },
          "loss": { "interpretation": "string", "nextNodeId": "string" },
          "inconclusive": { "interpretation": "string", "nextNodeId": "string" }
        }
      }
    ]
  },
  "competitivePositioning": {
    "description": "string",
    "competitors": [
      {
        "id": "string", "name": "string", "website": "https://competitor.com",
        "philosophy": "string",
        "freeTier": "string", "entryPaidPrice": "string", "valueMetric": "string",
        "enterpriseApproach": "string", "keyStrength": "string", "keyVulnerability": "string",
        "scores": { "usability": 0, "clarity": 0, "friction": 0, "trust": 0, "style": 0 }
      }
    ],
    "insight": "string"
  }
}`;

export const DECISION_TREE_SCHEMA_HINT = `{
  "id": "string",
  "summary": "${SUMMARY_FIELD_HINT}",
  "totalRevenueImpact": "${REVENUE_IMPACT_FIELD_HINT}",
  "primaryMetricLabel": "${PRIMARY_METRIC_LABEL_FIELD_HINT}",
  "primaryMetricValue": "${PRIMARY_METRIC_VALUE_FIELD_HINT}",
  "rpvImprovement": "${RPV_FIELD_HINT}",
  "decisionTree": {
    "rootNodeId": "string",
    "nodes": [
      {
        "id": "string", "name": "string", "hypothesis": "string",
        "impactScore": 0, "rationale": "string",
        "estimatedConversionUplift": "string", "estimatedRevenueImpact": "string",
        "branches": {
          "win": { "interpretation": "string", "nextNodeId": "string" },
          "loss": { "interpretation": "string", "nextNodeId": "string" },
          "inconclusive": { "interpretation": "string", "nextNodeId": "string" }
        }
      }
    ]
  },
  "holisticStrategy": [
    { "id": "string", "channel": "string", "recommendation": "string" }
  ]
}`;

export const INSIGHTS_SCHEMA_HINT = `{
  "heuristicAnalysis": {
    "usability": "string", "usabilityScore": 0,
    "clarity": "string", "clarityScore": 0,
    "friction": "string", "frictionScore": 0,
    "trust": "string", "trustScore": 0,
    "style": "string", "styleScore": 0
  },
  "designSystemInsights": "string",
  "copywritingInsights": "string",
  "businessModelAnalysis": "string",
  "keyFinding": "Written LAST. 1-2 sentences naming the single biggest reason this funnel underperforms, grounded in a specific page or element. A funnel PROBLEM — never a description of the roadmap or the plan.",
  "insightsSummary": "Written LAST. 60-90 words synthesising the four insight fields above into one connected read. Not a list, not a section-by-section restatement."
}`;

export const COMPETITIVE_SCHEMA_HINT = `{
  "competitivePositioning": {
    "description": "string",
    "competitors": [
      {
        "id": "string", "name": "string", "website": "https://competitor.com",
        "philosophy": "string",
        "freeTier": "string", "entryPaidPrice": "string", "valueMetric": "string",
        "enterpriseApproach": "string", "keyStrength": "string", "keyVulnerability": "string",
        "scores": { "usability": 0, "clarity": 0, "friction": 0, "trust": 0, "style": 0 }
      }
    ],
    "insight": "string"
  }
}`;

export interface RoadmapService {
  generate(opts: RoadmapOptions): Promise<RoadmapResult & { roadmapId: string; shareUrl: string }>;
  generateFromAnalysis(opts: {
    analysisId: string;
    likedIdeaNames?: string[];
    likedSlugs?: string[];
    dislikedSlugs?: string[];
    objective?: string;
    trafficVolume?: string;
    monthlyTransactions?: string;
    conversionRate?: string;
  }): Promise<
    RoadmapResult & { roadmapId: string; shareUrl: string; variations: readonly RoadmapVariation[] }
  >;
  save(roadmapData: unknown): Promise<string>;
  getById(id: string): Promise<RoadmapResult | null>;
}

export function createRoadmapService(
  anthropic: Anthropic,
  db: Db,
  appUrl: string,
  gemini?: GoogleGenAI,
): RoadmapService {
  // ── Single-call Claude roadmap (legacy fallback path) ──

  async function generateRoadmapWithClaude(
    opts: RoadmapOptions,
    prompt: string,
  ): Promise<RoadmapResult> {
    console.log('>>> STARTING AI ROADMAP GENERATION with provider: claude (single-call)');
    const startTime = Date.now();

    const result = await generateWithClaude(anthropic, {
      geminiModel: MODELS.geminiRoadmap,
      system: ROADMAP_SYSTEM,
      prompt,
      imageParts: opts.imageParts,
      maxTokens: 16384,
      schema: roadmapZodSchema,
      schemaHint: ROADMAP_SCHEMA_HINT,
    });

    const duration = Date.now() - startTime;
    console.log(`>>> AI ROADMAP GENERATION COMPLETED (claude, single-call) in ${duration}ms`);

    return result as RoadmapResult;
  }

  // ── Parallel Claude roadmap (3 calls, text-only) ──

  async function generateRoadmapParallel(
    promptInputs: RoadmapPromptInputs,
    cached?: {
      readonly insights?: z.infer<typeof insightsPartialSchema>;
      readonly competitive?: z.infer<typeof competitivePartialSchema>;
    },
    imageParts: readonly ImagePart[] = [],
  ): Promise<RoadmapResult> {
    const skippedCalls: string[] = [];
    if (cached?.insights) skippedCalls.push('B (insights — cached)');
    if (cached?.competitive) skippedCalls.push('C (competitive — cached)');
    const callCount = 3 - skippedCalls.length;
    console.log(
      `>>> STARTING PARALLEL AI ROADMAP GENERATION (${callCount} calls` +
        (imageParts.length > 0 ? `, ${imageParts.length} screenshots` : ', text-only') +
        `)` +
        (skippedCalls.length > 0 ? ` — skipping: ${skippedCalls.join(', ')}` : ''),
    );
    const startTime = Date.now();

    const [decisionTreeResult, insightsResult, competitiveResult] = await Promise.all([
      // Call A: Decision tree + holistic strategy — receives screenshots so the
      // model can reason about the actual pages when generating branch
      // interpretations and new test ideas, instead of just text summaries.
      (async () => {
        console.log(
          `[CRO:roadmap:parallel] Call A: Decision tree + holistic strategy` +
            (imageParts.length > 0 ? ` + ${imageParts.length} screenshots` : '') +
            `...`,
        );
        const callStart = Date.now();
        const r = await generateWithClaude(anthropic!, {
          model: MODELS.claudeHaiku,
          system: ROADMAP_SYSTEM,
          prompt: buildDecisionTreePrompt(promptInputs),
          imageParts,
          maxTokens: 16384,
          schema: decisionTreePartialSchema,
          schemaHint: DECISION_TREE_SCHEMA_HINT,
        });
        console.log(
          `[CRO:roadmap:parallel] Call A done in ${Date.now() - callStart}ms — ` +
            `nodes=${r.decisionTree?.nodes?.length ?? 0}`,
        );
        return r;
      })(),

      // Call B: Heuristic + design/copy/business insights (Haiku — simpler task)
      (async () => {
        if (cached?.insights) {
          console.log('[CRO:roadmap:parallel] Call B: Using cached insights (skipped)');
          return cached.insights;
        }
        console.log('[CRO:roadmap:parallel] Call B: Heuristic + insights...');
        const callStart = Date.now();
        try {
          const r = await generateWithClaude(anthropic!, {
            model: MODELS.claudeHaiku,
            system: ROADMAP_SYSTEM,
            prompt: buildInsightsPrompt(promptInputs),
            imageParts: [],
            maxTokens: 4096,
            schema: insightsPartialSchema,
            schemaHint: INSIGHTS_SCHEMA_HINT,
          });
          console.log(`[CRO:roadmap:parallel] Call B done in ${Date.now() - callStart}ms`);
          return r;
        } catch (err) {
          console.warn(
            '[CRO:roadmap:parallel] Call B FAILED, using placeholder insights:',
            err instanceof Error ? err.message : err,
          );
          return {
            heuristicAnalysis: {
              usability: 'Assessment unavailable — analysis call failed.',
              usabilityScore: 5,
              clarity: 'Assessment unavailable — analysis call failed.',
              clarityScore: 5,
              friction: 'Assessment unavailable — analysis call failed.',
              frictionScore: 5,
              trust: 'Assessment unavailable — analysis call failed.',
              trustScore: 5,
              style: 'Assessment unavailable — analysis call failed.',
              styleScore: 5,
            },
            designSystemInsights: 'Design system insights unavailable — analysis call failed.',
            copywritingInsights: 'Copywriting insights unavailable — analysis call failed.',
            businessModelAnalysis: 'Business model analysis unavailable — analysis call failed.',
            keyFinding: '',
            insightsSummary: '',
          };
        }
      })(),

      // Call C: Competitive positioning via Gemini-via-Vertex. Previously
      // used Claude + the server-side web_search tool, but that path is
      // pinned to the public Anthropic API (web_search isn't available on any
      // other provider) and 401s at peak hours. Gemini synthesizes competitors
      // from its knowledge + the observations. Same schema — downstream code
      // is unchanged. (Mirrors the CompetitiveResearcher agent.)
      (async () => {
        if (cached?.competitive) {
          console.log('[CRO:roadmap:parallel] Call C: Using cached competitive (skipped)');
          return cached.competitive;
        }
        console.log('[CRO:roadmap:parallel] Call C: Competitive positioning (Gemini)...');
        const callStart = Date.now();
        const corePrompt = buildCompetitivePrompt(promptInputs);
        // No schema block here — generateWithGeminiVertex appends its own from
        // the schemaHint we pass, so including it would double the instruction.
        const userPrompt = `${corePrompt}

Identify 2–4 REAL competitors operating in the same vertical, using your
knowledge of this market plus the observations above. For each competitor:
- name: the real company/product name
- website: its real homepage URL if you know it, verbatim; use an empty string
  if you are unsure — NEVER invent or guess a URL
- real, factual notes on pricing, positioning, or differentiators; do not
  fabricate specific numbers or claims you are not confident about`;
        try {
          const validated = await generateWithGeminiVertex<
            z.infer<typeof competitivePartialSchema>
          >({
            system: ROADMAP_SYSTEM,
            prompt: userPrompt,
            imageParts: [],
            schema: competitivePartialSchema,
            schemaHint: COMPETITIVE_SCHEMA_HINT,
            op: 'competitive_research',
            taskName: 'competitive-researcher',
            promptName: 'roadmap.system',
          });
          console.log(
            `[CRO:roadmap:parallel] Call C done in ${Date.now() - callStart}ms — ` +
              `competitors=${validated.competitivePositioning.competitors.length}`,
          );
          return validated;
        } catch (err) {
          console.warn(
            '[CRO:roadmap:parallel] Call C FAILED, using empty placeholder:',
            err instanceof Error ? err.message : err,
          );
          return {
            competitivePositioning: {
              description: 'Competitive analysis unavailable — Gemini competitive call failed.',
              competitors: [],
              insight: 'Unable to generate competitive insights at this time.',
            },
          };
        }
      })(),
    ]);

    const duration = Date.now() - startTime;
    console.log(`>>> PARALLEL AI ROADMAP GENERATION COMPLETED in ${duration}ms`);

    // Merge partial results into a complete RoadmapResult
    const merged = {
      id: decisionTreeResult.id,
      summary: decisionTreeResult.summary,
      totalRevenueImpact: decisionTreeResult.totalRevenueImpact,
      primaryMetricLabel: decisionTreeResult.primaryMetricLabel,
      primaryMetricValue: decisionTreeResult.primaryMetricValue,
      rpvImprovement: decisionTreeResult.rpvImprovement,
      heuristicAnalysis: insightsResult.heuristicAnalysis,
      designSystemInsights: insightsResult.designSystemInsights,
      copywritingInsights: insightsResult.copywritingInsights,
      businessModelAnalysis: insightsResult.businessModelAnalysis,
      keyFinding: insightsResult.keyFinding,
      insightsSummary: insightsResult.insightsSummary,
      holisticStrategy: decisionTreeResult.holisticStrategy,
      decisionTree: decisionTreeResult.decisionTree,
      competitivePositioning: competitiveResult.competitivePositioning,
    } as RoadmapResult;

    // Validate completeness (log-only — parallel path doesn't retry)
    const validation = validateRoadmapCompleteness(decisionTreeResult);
    if (!validation.valid) {
      console.warn(
        `[CRO:roadmap:parallel] Roadmap has ${validation.issues.length} validation issues: ` +
          validation.issues.map((i) => `${i.field}: ${i.problem}`).join('; '),
      );
    }

    return merged;
  }

  async function generateRoadmap(
    opts: RoadmapOptions,
    observationsText?: string,
    cached?: {
      readonly insights?: z.infer<typeof insightsPartialSchema>;
      readonly competitive?: z.infer<typeof competitivePartialSchema>;
    },
  ): Promise<RoadmapResult & { roadmapId: string; shareUrl: string }> {
    const totalStart = Date.now();
    const trafficNum = parseRangeToNumber(opts.trafficVolume ?? '');
    const transNum = parseRangeToNumber(opts.monthlyTransactions ?? '');
    let baselineCR = 0;
    if (trafficNum > 0 && transNum > 0) {
      baselineCR = (transNum / trafficNum) * 100;
    }

    console.log(
      `[CRO:roadmap] Starting Claude roadmap generation — ` +
        `tests=${opts.selectedTests.length}, images=${opts.imageParts.length}, ` +
        `hasObservationsText=${!!observationsText}, ` +
        `objective="${opts.objective}", traffic=${opts.trafficVolume}, ` +
        `txns=${opts.monthlyTransactions}, baselineCR=${baselineCR.toFixed(2)}%`,
    );

    let roadmapResult: RoadmapResult;

    if (observationsText) {
      console.log(
        `[CRO:roadmap] Using parallel path (text-only) — observationsText=${observationsText.length} chars`,
      );
      const promptInputs: RoadmapPromptInputs = {
        selectedTests: opts.selectedTests,
        dislikedTests: opts.dislikedTests,
        objective: opts.objective,
        trafficVolume: opts.trafficVolume,
        monthlyTransactions: opts.monthlyTransactions,
        baselineCR,
        observationsText,
      };
      roadmapResult = await generateRoadmapParallel(promptInputs, cached, opts.imageParts);
    } else {
      // Single-call path — used when we don't have batched observations
      // (e.g. legacy upload flow or small audits that fell through the
      // single-call analysis path).
      const prompt = buildRoadmapPrompt({
        selectedTests: opts.selectedTests,
        objective: opts.objective,
        trafficVolume: opts.trafficVolume,
        monthlyTransactions: opts.monthlyTransactions,
        baselineCR,
      });
      console.log(`[CRO:roadmap] Using single-call path — prompt=${prompt.length} chars`);
      roadmapResult = await generateRoadmapWithClaude(opts, prompt);
    }

    console.log(
      `[CRO:roadmap] Generation complete — nodes=${roadmapResult.decisionTree?.nodes?.length ?? 0}, ` +
        `competitors=${roadmapResult.competitivePositioning?.competitors?.length ?? 0}, ` +
        `holisticItems=${roadmapResult.holisticStrategy?.length ?? 0}, ` +
        `totalTime=${Date.now() - totalStart}ms`,
    );

    // Auto-save roadmap and return ID + share URL
    const roadmapId =
      Math.random().toString(36).substring(2, 15) + Math.random().toString(36).substring(2, 15);
    await roadmapRepo.save(db, roadmapId, JSON.stringify(roadmapResult));
    console.log(`[CRO:roadmap] Saved roadmapId=${roadmapId}`);

    const shareUrl = `${appUrl}/?roadmap=${roadmapId}`;
    return { ...roadmapResult, roadmapId, shareUrl };
  }

  return {
    generate: generateRoadmap,

    async generateFromAnalysis(opts) {
      const pipelineStart = Date.now();
      console.log(
        `[CRO:roadmap:fromAnalysis] Starting — analysisId=${opts.analysisId}, ` +
          `likedSlugs=${JSON.stringify(opts.likedSlugs ?? [])}, ` +
          `likedIdeaNames=${JSON.stringify(opts.likedIdeaNames ?? [])}`,
      );

      const raw = await analysisRepo.getById(db, opts.analysisId);
      if (!raw) {
        throw Object.assign(new Error('Analysis not found.'), {
          statusCode: 404,
        });
      }
      console.log(`[CRO:roadmap:fromAnalysis] Loaded stored analysis: ${raw.length} chars`);

      const stored = JSON.parse(raw);
      const analysisResult = stored.result ?? stored;
      const storedRunId: string | undefined = stored.runId;
      const storedSectionIndex: SectionIndexEntry[] = stored.sectionIndex ?? [];
      const storedObservations = stored.observations;
      const cachedInsights = stored.insights;
      const cachedCompetitive = stored.competitive;
      console.log(
        `[CRO:roadmap:fromAnalysis] Stored data — runId=${storedRunId ?? 'none'}, ` +
          `sectionIndex=${storedSectionIndex.length}, ` +
          `testIdeas=${(analysisResult.testIdeas ?? []).length}, ` +
          `observations=${storedObservations?.length ?? 0} batches, ` +
          `cachedInsights=${!!cachedInsights}, cachedCompetitive=${!!cachedCompetitive}`,
      );

      // Ensure test ideas have slugs
      const testIdeas = addSlugsToTestIdeas((analysisResult.testIdeas ?? []) as TestIdea[]);

      // Filter test ideas by slugs (preferred) or names (backward compat)
      let resolvedTests: TestIdea[];
      let filterMethod: string;
      if (opts.likedSlugs && Array.isArray(opts.likedSlugs) && opts.likedSlugs.length > 0) {
        resolvedTests = testIdeas.filter((t) => opts.likedSlugs!.includes(t.slug));
        filterMethod = 'likedSlugs';
      } else if (
        opts.likedIdeaNames &&
        Array.isArray(opts.likedIdeaNames) &&
        opts.likedIdeaNames.length > 0
      ) {
        resolvedTests = testIdeas.filter((t) => opts.likedIdeaNames!.includes(t.name));
        filterMethod = 'likedIdeaNames';
      } else {
        resolvedTests = testIdeas;
        filterMethod = 'all (no filter)';
      }
      console.log(
        `[CRO:roadmap:fromAnalysis] Resolved ${resolvedTests.length}/${testIdeas.length} tests via ${filterMethod}: ` +
          resolvedTests.map((t) => `"${t.slug ?? t.name}"`).join(', '),
      );

      // Ideas the operator explicitly rejected — matched the same way as
      // likedSlugs so the ids line up. Passed to the roadmap prompt as a hard
      // negative constraint so padding can't reintroduce them.
      const dislikedTests: TestIdea[] =
        opts.dislikedSlugs && Array.isArray(opts.dislikedSlugs) && opts.dislikedSlugs.length > 0
          ? testIdeas.filter((t) => opts.dislikedSlugs!.includes(t.slug))
          : [];
      if (dislikedTests.length > 0) {
        console.log(
          `[CRO:roadmap:fromAnalysis] Excluding ${dislikedTests.length} disliked test(s): ` +
            dislikedTests.map((t) => `"${t.slug ?? t.name}"`).join(', '),
        );
      }

      // Always build text context for the parallel roadmap path (no images needed)
      let observationsText: string;
      if (
        storedObservations &&
        Array.isArray(storedObservations) &&
        storedObservations.length > 0
      ) {
        observationsText = formatObservationsAsText(storedObservations);
        console.log(
          `[CRO:roadmap:fromAnalysis] Built observationsText from ${storedObservations.length} stored batches (${observationsText.length} chars)`,
        );
      } else {
        observationsText = buildAnalysisContextText(analysisResult);
        console.log(
          `[CRO:roadmap:fromAnalysis] Built observationsText from analysis result fallback (${observationsText.length} chars)`,
        );
      }

      const objective =
        opts.objective ??
        (opts.conversionRate ? 'Quiz Funnel Optimization' : 'General conversion optimization');
      const trafficVolume =
        opts.trafficVolume ??
        (opts.conversionRate ? `Current CR: ${opts.conversionRate}` : 'Unknown');
      const monthlyTransactions = opts.monthlyTransactions ?? 'Unknown';

      // Pre-compute deterministic variation URLs (no I/O)
      const variationRunId = `roadmap-var-${Date.now()}`;
      const matches =
        storedRunId && storedSectionIndex.length > 0
          ? matchTestsToSections(resolvedTests, storedSectionIndex)
          : [];
      const variations = computeVariationUrls(matches, variationRunId, appUrl);

      if (matches.length > 0) {
        console.log(
          `[CRO:roadmap:variations] Section matching: ${matches.length} matches from ${resolvedTests.length} tests × ${storedSectionIndex.length} sections`,
        );
        for (const m of matches) {
          console.log(
            `[CRO:roadmap:variations]   "${m.testSlug}" → section="${m.sectionEntry.semanticSlug}" (score=${m.score})`,
          );
        }
      } else {
        console.log(
          `[CRO:roadmap:fromAnalysis] Skipping variations — runId=${storedRunId ?? 'none'}, ` +
            `sectionIndex=${storedSectionIndex.length}, matches=${matches.length}`,
        );
      }

      // Load screenshots for the roadmap's decision-tree call — same curated
      // set the synthesizer used. Best-effort: empty array falls back cleanly
      // to text-only so a missing manifest never blocks roadmap generation.
      let roadmapImageParts: readonly ImagePart[] = [];
      if (storedRunId) {
        try {
          roadmapImageParts = await loadImagePartsForRunId(storedRunId);
          console.log(
            `[CRO:roadmap:fromAnalysis] Loaded ${roadmapImageParts.length} screenshots for roadmap (runId=${storedRunId})`,
          );
        } catch (err) {
          console.warn(
            `[CRO:roadmap:fromAnalysis] Screenshot load failed — proceeding text-only: ` +
              `${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      // Generate roadmap (await this — it's the critical path)
      const roadmapResult = await generateRoadmap(
        {
          selectedTests: resolvedTests,
          dislikedTests,
          imageParts: roadmapImageParts,
          objective,
          trafficVolume,
          monthlyTransactions,
        },
        observationsText,
        cachedInsights || cachedCompetitive
          ? { insights: cachedInsights, competitive: cachedCompetitive }
          : undefined,
      );

      // Merge pre-computed variation URLs into decision tree nodes
      let enrichedResult = roadmapResult;
      if (variations.length > 0) {
        const slugToUrl = new Map(variations.map((v) => [v.testSlug, v.variationUrl]));
        const enrichedNodes = roadmapResult.decisionTree.nodes.map((node) => {
          const nodeSlug = generateSlug(node.name);
          const variationUrl = slugToUrl.get(nodeSlug);
          if (variationUrl) {
            console.log(
              `[CRO:roadmap:merge] Node "${node.name}" (slug="${nodeSlug}") → ${variationUrl}`,
            );
          }
          return variationUrl ? { ...node, variationUrl } : node;
        });
        const matched = enrichedNodes.filter((n) => n.variationUrl).length;
        console.log(
          `[CRO:roadmap:merge] Matched ${matched}/${enrichedNodes.length} nodes with variation URLs`,
        );
        enrichedResult = {
          ...roadmapResult,
          decisionTree: { ...roadmapResult.decisionTree, nodes: enrichedNodes },
        };
      }

      // Fire variation image generation in background (non-blocking).
      // Skipped silently when no Gemini client — image gen has no Claude
      // equivalent, so the roadmap response just lacks variation thumbnails.
      if (matches.length > 0 && gemini) {
        generateVariationsForMatches(gemini, matches, variationRunId, appUrl)
          .then((results) =>
            console.log(
              `[CRO:roadmap:bg-variations] Complete: ${results.length}/${matches.length} generated`,
            ),
          )
          .catch((err) =>
            console.error(
              `[CRO:roadmap:bg-variations] Failed: ${err instanceof Error ? err.message : String(err)}`,
            ),
          );
      }

      console.log(
        `[CRO:roadmap:fromAnalysis] Pipeline complete — totalTime=${Date.now() - pipelineStart}ms, ` +
          `variations=${variations.length} (URLs pre-computed, images generating in background)`,
      );

      return { ...enrichedResult, variations };
    },

    async save(roadmapData) {
      const id =
        Math.random().toString(36).substring(2, 15) + Math.random().toString(36).substring(2, 15);
      await roadmapRepo.save(db, id, JSON.stringify(roadmapData));
      return id;
    },

    async getById(id) {
      const raw = await roadmapRepo.getById(db, id);
      if (!raw) return null;
      return JSON.parse(raw) as RoadmapResult;
    },
  };
}
