/**
 * Iterate service — generates alternative A/B test ideas via Claude Haiku.
 *
 * Migrated from Gemini Flash → Claude Haiku as part of the Gemini exit.
 * Same input/output shape; consumers (iterate routes) are unaffected.
 */

import type Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { generateWithClaude } from "../shared/claude-cro.js";
import { getPrompt } from "../console/prompt-registry.js";
import { MODELS } from "../../config.js";
import type { ImagePart } from "../shared/types.js";

const PROMPT_NAME = "iterate.system";

const iterateSchema = z.object({
  name: z.string(),
  hypothesis: z.string(),
  impact: z.string(),
  effort: z.string(),
  rationale: z.string(),
});

const ITERATE_SCHEMA_HINT = `{
  "name": "string — short, distinct test name",
  "hypothesis": "string",
  "impact": "High | Medium | Low",
  "effort": "High | Medium | Low",
  "rationale": "string — one-sentence rationale"
}`;

export interface IterateService {
  iterate(
    originalIdea: { name: string; hypothesis: string; rationale: string },
    images?: readonly ImagePart[],
  ): Promise<{
    name: string;
    hypothesis: string;
    impact: string;
    effort: string;
    rationale: string;
  }>;
}

export function createIterateService(anthropic: Anthropic): IterateService {
  return {
    async iterate(originalIdea, images = []) {
      console.log(
        `>>> STARTING AI ITERATION with model: ${MODELS.claudeHaiku}`,
      );
      const startTime = Date.now();

      const userPrompt = `I have this A/B test idea: "${originalIdea.name}".
Hypothesis: ${originalIdea.hypothesis}
Rationale: ${originalIdea.rationale}

Generate an ALTERNATIVE A/B test idea for the same objective or topic.
It should be different but equally high-impact.`;

      const result = await generateWithClaude(anthropic, {
        model: MODELS.claudeHaiku,
        system: getPrompt(PROMPT_NAME),
        prompt: userPrompt,
        imageParts: images,
        maxTokens: 2048,
        schema: iterateSchema,
        schemaHint: ITERATE_SCHEMA_HINT,
        observability: { promptName: PROMPT_NAME, taskName: "iterate" },
      });

      console.log(
        `>>> AI ITERATION COMPLETED in ${Date.now() - startTime}ms`,
      );
      return result;
    },
  };
}
