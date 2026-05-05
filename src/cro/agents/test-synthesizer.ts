/**
 * Test Idea Synthesizer Agent — generates 5 high-impact test ideas from
 * page observations using Claude Sonnet.
 *
 * Reuses the existing synthesis prompt and analysis schema from the
 * single-call analysis path, but accepts pre-computed observations
 * instead of raw screenshots.
 */

import type Anthropic from "@anthropic-ai/sdk";
import type { GoogleGenAI } from "@google/genai";
import type { AnalysisResult } from "../shared/types.js";
import type { VisualAnalystObservation } from "./visual-analyst.js";
import { generateWithClaude } from "../shared/claude-cro.js";
import { buildSynthesisPrompt } from "../shared/prompts.js";
import { getPrompt } from "../console/prompt-registry.js";

const SYNTHESIS_PROMPT_NAME = "synthesis.system";
import {
  analysisZodSchema,
  normalizeAnalysisResponse,
  ANALYSIS_SCHEMA_HINT,
} from "../analysis/service.js";
import { analysisResponseSchema } from "../shared/gemini.js";
import { addSlugsToTestIdeas } from "../shared/utils.js";
import { MODELS } from "../../config.js";

const DEFAULT_MODEL = MODELS.claudeSonnet;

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
  private readonly gemini?: GoogleGenAI;
  private readonly model: string;

  constructor(
    anthropic: Anthropic,
    gemini?: GoogleGenAI,
    model = DEFAULT_MODEL,
  ) {
    this.anthropic = anthropic;
    this.gemini = gemini;
    this.model = model;
  }

  /**
   * Synthesize 5 test ideas from page observations.
   *
   * @param observations - Per-page CRO observations from the visual analyst
   * @param businessContext - Business context text (objective, traffic, etc.)
   */
  async synthesize(
    observations: readonly VisualAnalystObservation[],
    businessContext: string,
  ): Promise<AnalysisResult> {
    if (observations.length === 0) {
      throw new Error(
        `[CRO:test-synthesizer] 0 observations provided — cannot produce meaningful test ideas. ` +
        `This indicates visual analysis failed for all pages.`,
      );
    }

    console.log(
      `[CRO:test-synthesizer] Synthesizing from ${observations.length} page observations`,
    );
    const start = Date.now();

    const batchObs = toBatchFormat(observations);
    const prompt = buildSynthesisPrompt(batchObs, businessContext);

    const result = await generateWithClaude(this.anthropic, {
      model: this.model,
      system: getPrompt(SYNTHESIS_PROMPT_NAME),
      prompt,
      imageParts: [],
      maxTokens: 8192,
      schema: analysisZodSchema,
      schemaHint: ANALYSIS_SCHEMA_HINT,
      gemini: this.gemini,
      geminiResponseSchema: analysisResponseSchema,
      normalize: normalizeAnalysisResponse,
      observability: { promptName: SYNTHESIS_PROMPT_NAME, taskName: "test-synthesizer" },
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
