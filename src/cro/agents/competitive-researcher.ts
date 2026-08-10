/**
 * Competitive Researcher Agent — identifies competitors and benchmarks
 * using Claude with Anthropic's server-side `web_search` tool.
 *
 * Replaces roadmap Call C — pre-computed during analysis phase so roadmap
 * generation can skip this expensive call.
 *
 * Migrated from Gemini Flash + Google Search grounding → Claude with the
 * web_search_20250305 tool. Anthropic runs the search server-side and the
 * model autonomously decides when to fire it (typically 1–3 searches per
 * audit). Returns the same CompetitiveResult shape so downstream code is
 * unchanged.
 */

import type Anthropic from "@anthropic-ai/sdk";
import type { z } from "zod";
import type { VisualAnalystObservation } from "./visual-analyst.js";
import { withLlmCall } from "../../observability/llm-instrument.js";
import { callWithRetry } from "../shared/call-with-retry.js";
import { extractJson } from "../../ai/claude-client.js";
import { buildCompetitivePrompt, type RoadmapPromptInputs } from "../shared/prompts.js";
import {
  competitivePartialSchema,
  COMPETITIVE_SCHEMA_HINT,
} from "../roadmap/service.js";
import { MODELS } from "../../config.js";
import { getPrompt } from "../console/prompt-registry.js";
import { createAnthropicClient } from "../../ai/anthropic-provider.js";

const DEFAULT_MODEL = MODELS.claudeSonnet;
const ROADMAP_PROMPT_NAME = "roadmap.system";
const MAX_TOKENS = 4096;
const MAX_SEARCHES = 5;
// web_search_20250305 performs up to MAX_SEARCHES live searches server-side
// before returning — empirically 2–4 min per call. 90s was too short and
// caused back-to-back zombie gate slots. 5 min gives each attempt headroom.
const TIMEOUT_MS = 5 * 60_000;
const MAX_ATTEMPTS = 2;
const BACKOFF_MS = [15_000];

const claudeLogger = {
  info: (m: string) => console.log(m),
  warning: (m: string) => console.warn(m),
  error: (m: string) => console.error(m),
};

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
 * (already overridable via shared/prompts.ts) and append two things the
 * web_search-equipped model needs to know:
 *   1. that it has a search tool and should use it freely
 *   2. the JSON schema it MUST return as its final message — without this
 *      the model frequently writes a prose summary plus citations and we
 *      can't extract structured competitor data.
 */
function buildUserPrompt(corePrompt: string): string {
  return `${corePrompt}

You have a \`web_search\` tool available. Use it 1–3 times to find:
- 2–4 actual competitors operating in the same vertical
- Each competitor's real homepage URL (report it verbatim in \`website\`; empty string if you never saw it in a search result)
- Real public information about each competitor's pricing, positioning, or differentiators

After your research, respond with a SINGLE JSON object — no prose before or
after, no markdown, no code fences — matching this exact schema:

${COMPETITIVE_SCHEMA_HINT}`;
}

export class CompetitiveResearcher {
  private readonly anthropic: Anthropic;
  private readonly model: string;

  constructor(_anthropic: Anthropic, model = DEFAULT_MODEL) {
    // Pinned to direct provider — Anthropic's server-side `web_search`
    // tool isn't supported on AWS Bedrock (Bedrock returns 400 "request
    // not valid" for the `web_search_20250305` tool type). The injected
    // `_anthropic` may route through Bedrock when LLM_PROVIDER=bedrock,
    // so we ignore it here and construct a direct-provider client just
    // for this agent. Everything else inherits the env-driven default.
    this.anthropic = createAnthropicClient({ provider: "direct" });
    this.model = model;
  }

  /**
   * Research competitors via Claude + web_search. One model call; the model
   * autonomously fires search queries server-side and synthesizes results
   * into the required JSON schema in its final text block.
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

    const corePrompt = buildCompetitivePrompt(promptInputs);
    const userPrompt = buildUserPrompt(corePrompt);
    const system = getPrompt(ROADMAP_PROMPT_NAME);

    try {
      const response = await callWithRetry(
        () =>
          withLlmCall(
            {
              provider: "claude",
              model: this.model,
              op: "competitive_research",
              promptName: ROADMAP_PROMPT_NAME,
              taskName: "competitive-researcher",
              input: {
                system,
                prompt: userPrompt,
                schemaHint: COMPETITIVE_SCHEMA_HINT,
                maxTokens: MAX_TOKENS,
                tools: ["web_search"],
              },
            },
            () =>
              this.anthropic.messages.create({
                model: this.model,
                max_tokens: MAX_TOKENS,
                system,
                tools: [
                  {
                    type: "web_search_20250305",
                    name: "web_search",
                    max_uses: MAX_SEARCHES,
                  } as unknown as Anthropic.Messages.ToolUnion,
                ],
                messages: [{ role: "user", content: userPrompt }],
              }),
          ),
        {
          label: `claude:${this.model}:competitive_research`,
          timeoutMs: TIMEOUT_MS,
          maxAttempts: MAX_ATTEMPTS,
          backoffMs: BACKOFF_MS,
          logger: claudeLogger,
        },
      );

      // Concatenate all text blocks — Claude may interleave search results,
      // tool_use blocks, and text. We want only the trailing structured
      // JSON, so we join everything and let extractJson pick out the last
      // {...} segment.
      const textBlocks = response.content.filter(
        (b): b is Anthropic.Messages.TextBlock => b.type === "text",
      );
      const responseText = textBlocks.map((b) => b.text).join("\n");
      const json = extractJson(responseText);
      if (!json) {
        throw new Error(
          "Claude web_search response had no extractable JSON",
        );
      }
      const parsed = JSON.parse(json);
      const validated = competitivePartialSchema.safeParse(parsed);
      if (!validated.success) {
        throw new Error(
          `competitive schema validation failed: ${validated.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
        );
      }

      console.log(
        `[CRO:competitive-researcher] Done in ${Date.now() - start}ms — ` +
          `competitors=${validated.data.competitivePositioning.competitors.length}`,
      );
      return validated.data;
    } catch (err) {
      console.warn(
        "[CRO:competitive-researcher] Failed:",
        err instanceof Error ? err.message : err,
      );
      return {
        competitivePositioning: {
          description: "Competitive analysis unavailable — Claude web_search call failed.",
          competitors: [],
          insight: "Unable to generate competitive insights at this time.",
        },
      };
    }
  }
}
