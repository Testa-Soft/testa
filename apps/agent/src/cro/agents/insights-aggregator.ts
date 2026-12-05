/**
 * Insights Aggregator Agent — generates heuristic scores, design system
 * insights, copywriting insights, and business model analysis from page
 * observations using Claude Sonnet.
 *
 * Replaces roadmap Call B — pre-computed during analysis phase so roadmap
 * generation can skip this expensive call.
 */

import type Anthropic from "@anthropic-ai/sdk";
import type { z } from "zod";
import type { VisualAnalystObservation } from "./visual-analyst.js";
import { generateWithClaude } from "../shared/claude-cro.js";
import { buildInsightsPrompt, type RoadmapPromptInputs } from "../shared/prompts.js";
import {
  insightsPartialSchema,
  INSIGHTS_SCHEMA_HINT,
} from "../roadmap/service.js";
import { MODELS } from "../../config.js";
import { getPrompt } from "../console/prompt-registry.js";

const DEFAULT_MODEL = MODELS.claudeSonnet;
/** Stable name for the prompt registry / override editor. */
const INSIGHTS_PROMPT_NAME = "insights.system";

export type InsightsResult = z.infer<typeof insightsPartialSchema>;

/** Format observations as text for the insights prompt. */
function formatObservationsText(
  observations: readonly VisualAnalystObservation[],
): string {
  return observations
    .map(
      (obs) =>
        `PAGE: "${obs.pageTitle}" (${obs.pageUrl})
  Issues: ${obs.issues.join("; ")}
  Opportunities: ${obs.opportunities.join("; ")}
  Heuristics: usability=${obs.heuristicNotes.usability}, clarity=${obs.heuristicNotes.clarity}, friction=${obs.heuristicNotes.friction}, trust=${obs.heuristicNotes.trust}, style=${obs.heuristicNotes.style}`,
    )
    .join("\n\n");
}

export class InsightsAggregator {
  private readonly anthropic: Anthropic;
  private readonly model: string;

  constructor(anthropic: Anthropic, model = DEFAULT_MODEL) {
    this.anthropic = anthropic;
    this.model = model;
  }

  /**
   * Aggregate page observations into heuristic scores and insights.
   *
   * @param observations - Per-page CRO observations from the visual analyst
   * @param businessContext - Business context text (objective, traffic, etc.)
   */
  async aggregate(
    observations: readonly VisualAnalystObservation[],
    businessContext: string,
  ): Promise<InsightsResult> {
    console.log(
      `[CRO:insights-aggregator] Aggregating from ${observations.length} page observations`,
    );
    const start = Date.now();

    const observationsText = formatObservationsText(observations);

    // Build prompt using the existing roadmap prompt builder
    const promptInputs: RoadmapPromptInputs = {
      selectedTests: [],
      objective: businessContext,
      trafficVolume: "Unknown",
      monthlyTransactions: "Unknown",
      baselineCR: 0,
      observationsText,
    };

    const result = await generateWithClaude(this.anthropic, {
      model: this.model,
      geminiModel: MODELS.geminiRoadmap,
      system: getPrompt(INSIGHTS_PROMPT_NAME),
      prompt: buildInsightsPrompt(promptInputs),
      imageParts: [],
      maxTokens: 4096,
      schema: insightsPartialSchema,
      schemaHint: INSIGHTS_SCHEMA_HINT,
    });

    console.log(
      `[CRO:insights-aggregator] Done in ${Date.now() - start}ms — ` +
        `usabilityScore=${result.heuristicAnalysis.usabilityScore}`,
    );

    return result;
  }
}
