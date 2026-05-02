/**
 * Competitive Researcher Agent — identifies competitors and benchmarks
 * using Gemini Flash with Google Search grounding, with Claude Sonnet fallback.
 *
 * Replaces roadmap Call C — pre-computed during analysis phase so roadmap
 * generation can skip this expensive call.
 */

import type Anthropic from "@anthropic-ai/sdk";
import type { GoogleGenAI } from "@google/genai";
import type { z } from "zod";
import type { VisualAnalystObservation } from "./visual-analyst.js";
import { withRetry } from "../shared/gemini.js";
import { withLlmCall } from "../../observability/llm-instrument.js";
import { generateWithClaude } from "../shared/claude-cro.js";
import { buildCompetitivePrompt, type RoadmapPromptInputs } from "../shared/prompts.js";
import {
  competitivePartialSchema,
  COMPETITIVE_SCHEMA_HINT,
} from "../roadmap/service.js";
import { MODELS } from "../../config.js";

const ROADMAP_SYSTEM = `You are a world-class CRO Strategist and Business Consultant. You specialize in A/B testing roadmaps, conversion optimization, competitive analysis, and business growth strategy. Respond with structured JSON only.`;

export type CompetitiveResult = z.infer<typeof competitivePartialSchema>;

/** Format observations as text for the competitive prompt. */
function formatObservationsText(
  observations: readonly VisualAnalystObservation[],
): string {
  return observations
    .map(
      (obs) =>
        `PAGE: "${obs.pageTitle}" (${obs.pageUrl})
  Issues: ${obs.issues.join("; ")}
  Opportunities: ${obs.opportunities.join("; ")}`,
    )
    .join("\n\n");
}

export class CompetitiveResearcher {
  private readonly gemini: GoogleGenAI;
  private readonly anthropic?: Anthropic;

  constructor(gemini: GoogleGenAI, anthropic?: Anthropic) {
    this.gemini = gemini;
    this.anthropic = anthropic;
  }

  /**
   * Research competitors using Gemini + Google Search, with Claude fallback.
   *
   * @param observations - Per-page CRO observations from the visual analyst
   * @param businessContext - Business context text (objective, etc.)
   */
  async research(
    observations: readonly VisualAnalystObservation[],
    businessContext: string,
  ): Promise<CompetitiveResult> {
    console.log(
      `[CRO:competitive-researcher] Researching from ${observations.length} page observations`,
    );
    const start = Date.now();

    const observationsText = formatObservationsText(observations);

    const promptInputs: RoadmapPromptInputs = {
      selectedTests: [],
      objective: businessContext,
      trafficVolume: "Unknown",
      monthlyTransactions: "Unknown",
      baselineCR: 0,
      observationsText,
    };

    const prompt = buildCompetitivePrompt(promptInputs);

    // Try Gemini + Google Search first
    try {
      const response = await withRetry(
        () =>
          withLlmCall(
            { provider: "gemini", model: MODELS.geminiFlash, op: "competitive_research" },
            () => this.gemini.models.generateContent({
              model: MODELS.geminiFlash,
              contents: [{ parts: [{ text: prompt }] }],
              config: {
                tools: [{ googleSearch: {} }],
              },
            }),
          ),
        2,
        2000,
      );

      const rawText = response.text ?? "";
      const jsonMatch = rawText.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        const parsed = JSON.parse(jsonMatch[0]);
        const validated = competitivePartialSchema.safeParse(parsed);
        if (validated.success) {
          console.log(
            `[CRO:competitive-researcher] Done (Gemini) in ${Date.now() - start}ms — ` +
              `competitors=${validated.data.competitivePositioning.competitors.length}`,
          );
          return validated.data;
        }
        console.warn(
          "[CRO:competitive-researcher] Gemini response failed validation, trying Claude fallback",
        );
      } else {
        console.warn(
          "[CRO:competitive-researcher] No JSON found in Gemini response, trying Claude fallback",
        );
      }
    } catch (err) {
      console.warn(
        "[CRO:competitive-researcher] Gemini failed:",
        err instanceof Error ? err.message : err,
      );
    }

    // Claude fallback
    if (this.anthropic) {
      const result = await generateWithClaude(this.anthropic, {
        model: MODELS.claudeHaiku,
        system: ROADMAP_SYSTEM,
        prompt,
        imageParts: [],
        maxTokens: 4096,
        schema: competitivePartialSchema,
        schemaHint: COMPETITIVE_SCHEMA_HINT,
      });

      console.log(
        `[CRO:competitive-researcher] Done (Claude fallback) in ${Date.now() - start}ms — ` +
          `competitors=${result.competitivePositioning.competitors.length}`,
      );
      return result;
    }

    // All failed
    console.warn("[CRO:competitive-researcher] All providers failed, returning empty");
    return {
      competitivePositioning: {
        description: "Competitive analysis unavailable — all providers failed.",
        competitors: [],
        insight: "Unable to generate competitive insights at this time.",
      },
    };
  }
}
