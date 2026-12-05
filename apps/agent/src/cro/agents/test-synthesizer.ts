/**
 * Test Idea Synthesizer Agent — generates 5 high-impact test ideas from
 * page observations using Claude Sonnet.
 *
 * Reuses the existing synthesis prompt and analysis schema from the
 * single-call analysis path, but accepts pre-computed observations
 * instead of raw screenshots.
 */

import type Anthropic from "@anthropic-ai/sdk";
import type { AnalysisResult, ImagePart } from "../shared/types.js";
import type { VisualAnalystObservation } from "./visual-analyst.js";
import type { InsightsResult } from "./insights-aggregator.js";
import type { CompetitiveResult } from "./competitive-researcher.js";
import { generateWithClaude } from "../shared/claude-cro.js";
import { buildSynthesisPrompt } from "../shared/prompts.js";
import { getPrompt } from "../console/prompt-registry.js";
import {
  analysisZodSchema,
  normalizeAnalysisResponse,
  ANALYSIS_SCHEMA_HINT,
} from "../analysis/service.js";
import { addSlugsToTestIdeas } from "../shared/utils.js";
import { MODELS, CRO } from "../../config.js";

/**
 * Optional analysis context the synthesizer can incorporate when it
 * generates test ideas. Both fields are best-effort — when an agent
 * hasn't completed by the time the synthesizer fires, we just skip
 * including them rather than block synthesis.
 */
export interface SynthesisContext {
  readonly insights?: InsightsResult;
  readonly competitive?: CompetitiveResult;
  /**
   * Honest baseline math derived from `trafficVolume` +
   * `monthlyTransactions`. Lets the model anchor its impact estimates
   * to a real number instead of guessing from a range string.
   */
  readonly baseline?: {
    readonly monthlyTraffic?: number;
    readonly monthlyTransactions?: number;
    /** baselineCR (%) = transactions / traffic × 100. Undefined when either input missing. */
    readonly baselineConversionRatePct?: number;
  };
}

const DEFAULT_MODEL = MODELS.claudeSonnet;
const SYNTHESIS_PROMPT_NAME = "synthesis.system";

/** Convert VisualAnalystObservation[] to the batch format expected by buildSynthesisPrompt. */
function toBatchFormat(observations: readonly VisualAnalystObservation[]) {
  return [
    {
      pageObservations: observations.map((obs) => ({
        pageUrl: obs.pageUrl,
        pageTitle: obs.pageTitle,
        issues: obs.issues,
        opportunities: obs.opportunities,
        heuristicNotes: obs.heuristicNotes,
      })),
      crossPagePatterns: [] as string[],
      quickWins: [] as string[],
    },
  ];
}

export class TestSynthesizer {
  private readonly anthropic: Anthropic;
  private readonly model: string;

  constructor(anthropic: Anthropic, model = DEFAULT_MODEL) {
    this.anthropic = anthropic;
    this.model = model;
  }

  /**
   * Synthesize 5 test ideas from page observations.
   *
   * @param observations - Per-page CRO observations from the visual analyst
   * @param businessContext - Business context text (objective, traffic, etc.)
   * @param context - Optional insights/competitive/baseline-math signals.
   *                  When provided, the synthesizer prompt is enriched so
   *                  test ideas reference heuristic gaps, competitive
   *                  positioning, and honest baseline metrics.
   * @param imageParts - Optional multimodal screenshots. When provided, the
   *                  synthesis call sends pixels alongside the text prompt
   *                  so Sonnet can reason about the actual pages instead
   *                  of just the visual analyst's text summary. This is
   *                  the load-bearing difference vs. the old Gemini POC.
   */
  async synthesize(
    observations: readonly VisualAnalystObservation[],
    businessContext: string,
    context?: SynthesisContext,
    imageParts?: readonly ImagePart[],
  ): Promise<AnalysisResult> {
    if (observations.length === 0) {
      throw new Error(
        `[CRO:test-synthesizer] 0 observations provided — cannot produce meaningful test ideas. ` +
        `This indicates visual analysis failed for all pages.`,
      );
    }

    const images = imageParts ?? [];
    const thinkingBudget = CRO.synthesisThinkingBudget;
    console.log(
      `[CRO:test-synthesizer] Synthesizing from ${observations.length} page observations` +
        (context?.insights ? " + insights" : "") +
        (context?.competitive ? " + competitive" : "") +
        (context?.baseline?.baselineConversionRatePct !== undefined
          ? ` + baselineCR=${context.baseline.baselineConversionRatePct.toFixed(2)}%`
          : "") +
        (images.length > 0 ? ` + ${images.length} screenshots (multimodal)` : "") +
        (thinkingBudget > 0 ? ` + extended-thinking(budget=${thinkingBudget})` : ""),
    );
    const start = Date.now();

    const batchObs = toBatchFormat(observations);
    const prompt = buildSynthesisPrompt(batchObs, businessContext, context);

    const result = await generateWithClaude(this.anthropic, {
      model: this.model,
      geminiModel: MODELS.geminiIdeaGen,
      system: getPrompt(SYNTHESIS_PROMPT_NAME),
      prompt,
      imageParts: images,
      maxTokens: 8192,
      schema: analysisZodSchema,
      schemaHint: ANALYSIS_SCHEMA_HINT,
      normalize: normalizeAnalysisResponse,
      observability: { promptName: SYNTHESIS_PROMPT_NAME, taskName: "test-synthesizer" },
      // Extended thinking — enabled when CRO_SYNTHESIS_THINKING_BUDGET > 0.
      // The model reasons internally before generating ideas, which produces
      // more non-obvious, higher-signal hypotheses (the structural advantage
      // Gemini's ThinkingLevel.MINIMAL mode has over our standard generation).
      // Requires LLM_PROVIDER=direct; leave unset on Bedrock.
      ...(thinkingBudget > 0
        ? { extendedThinking: { budgetTokens: thinkingBudget } }
        : {}),
    });

    const analysis: AnalysisResult = {
      ...result,
      testIdeas: addSlugsToTestIdeas(result.testIdeas),
      criticalFixes: result.criticalFixes ?? [],
    };

    console.log(
      `[CRO:test-synthesizer] Done in ${Date.now() - start}ms — ` +
        `testIdeas=${analysis.testIdeas.length}, criticalFixes=${analysis.criticalFixes?.length ?? 0}`,
    );

    return analysis;
  }
}
