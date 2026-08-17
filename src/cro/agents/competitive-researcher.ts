/**
 * Competitive Researcher Agent — identifies competitors and benchmarks.
 *
 * Runs on **Gemini-via-Vertex** (`generateWithGeminiVertex`). It previously
 * used Claude with Anthropic's server-side `web_search` tool, but that tool is
 * NOT supported on Bedrock, which pinned this agent to the public Anthropic
 * API — the one path we cannot route around Anthropic's peak-hour auth/
 * congestion flakiness (the recurring 401 cluster). Gemini has no such
 * constraint, so this step no longer depends on the public Anthropic API.
 *
 * Trade-off vs the Claude version: no live server-side web search. Gemini
 * synthesizes competitors from its training knowledge + the page observations.
 * Grounding (Google Search) can be layered back on later if live results are
 * required. Returns the same `CompetitiveResult` shape — downstream unchanged.
 */

import type Anthropic from "@anthropic-ai/sdk";
import type { z } from "zod";
import type { VisualAnalystObservation } from "./visual-analyst.js";
import { generateWithGeminiVertex } from "../../ai/fallback-router.js";
import { buildCompetitivePrompt, type RoadmapPromptInputs } from "../shared/prompts.js";
import {
  competitivePartialSchema,
  COMPETITIVE_SCHEMA_HINT,
} from "../roadmap/service.js";
import { MODELS } from "../../config.js";
import { getPrompt } from "../console/prompt-registry.js";

const DEFAULT_MODEL = MODELS.geminiIdeaGen;
const ROADMAP_PROMPT_NAME = "roadmap.system";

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

/**
 * Build the user-facing instruction. We keep buildCompetitivePrompt's body
 * (already overridable via shared/prompts.ts) and append guidance for the
 * (search-less) Gemini path. The JSON-schema requirement is NOT appended here
 * — `generateWithGeminiVertex` appends its own schema instruction from the
 * `schemaHint` we pass, so doing it here would double it.
 */
function buildUserPrompt(corePrompt: string): string {
  return `${corePrompt}

Identify 2–4 REAL competitors operating in the same vertical, using your
knowledge of this market plus the page observations above. For each competitor:
- name: the real company/product name
- website: its real homepage URL if you know it, verbatim; use an empty string
  if you are unsure — NEVER invent or guess a URL
- real, factual notes on pricing, positioning, or differentiators; do not
  fabricate specific numbers or claims you are not confident about`;
}

export class CompetitiveResearcher {
  private readonly model: string;

  // The `_anthropic` param is retained for call-site compatibility (the
  // orchestrator still injects the shared client) but is unused: this agent
  // now runs entirely on Gemini-via-Vertex.
  constructor(_anthropic: Anthropic, model = DEFAULT_MODEL) {
    this.model = model;
  }

  /**
   * Research competitors via Gemini-via-Vertex. One structured call; Gemini
   * synthesizes competitors from its knowledge + the page observations and
   * returns the required JSON schema (`generateWithGeminiVertex` handles
   * parse + schema-repair + backup-model retry internally).
   *
   * @param observations - Per-page CRO observations from the visual analyst
   * @param businessContext - Business context text (objective, etc.)
   */
  async research(
    observations: readonly VisualAnalystObservation[],
    businessContext: string,
  ): Promise<CompetitiveResult> {
    console.log(
      `[CRO:competitive-researcher] Researching (Gemini) from ${observations.length} page observations`,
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

    const corePrompt = buildCompetitivePrompt(promptInputs);
    const userPrompt = buildUserPrompt(corePrompt);
    const system = getPrompt(ROADMAP_PROMPT_NAME);

    try {
      const validated = await generateWithGeminiVertex<CompetitiveResult>({
        system,
        prompt: userPrompt,
        imageParts: [],
        schema: competitivePartialSchema,
        schemaHint: COMPETITIVE_SCHEMA_HINT,
        model: this.model,
        // Observability — attribute this Gemini call to the competitive step
        // so it shows up as `competitive-researcher` in the console timeline
        // and call log (auditId/jobId come from the ambient LLM context).
        op: "competitive_research",
        taskName: "competitive-researcher",
        promptName: ROADMAP_PROMPT_NAME,
      });

      console.log(
        `[CRO:competitive-researcher] Done in ${Date.now() - start}ms — ` +
          `competitors=${validated.competitivePositioning.competitors.length}`,
      );
      return validated;
    } catch (err) {
      console.warn(
        "[CRO:competitive-researcher] Failed:",
        err instanceof Error ? err.message : err,
      );
      return {
        competitivePositioning: {
          description: "Competitive analysis unavailable — Gemini competitive call failed.",
          competitors: [],
          insight: "Unable to generate competitive insights at this time.",
        },
      };
    }
  }
}
