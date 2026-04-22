/**
 * Iterate service — generates alternative A/B test ideas via Gemini.
 */

import type { GoogleGenAI } from "@google/genai";
import {
  withRetry,
  iterateResponseSchema,
  ThinkingLevel,
} from "../shared/gemini.js";
import { ITERATE_SYSTEM_INSTRUCTION } from "../shared/prompts.js";
import type { ImagePart } from "../shared/types.js";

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

export function createIterateService(ai: GoogleGenAI): IterateService {
  return {
    async iterate(originalIdea, images = []) {
      console.log(
        ">>> STARTING AI ITERATION with model: gemini-3.1-flash-lite-preview",
      );
      const startTime = Date.now();

      const response = await withRetry(() =>
        ai.models.generateContent({
          model: "gemini-3.1-flash-lite-preview",
          contents: [
            {
              parts: [
                ...(images as ImagePart[]),
                {
                  text: `I have this A/B test idea: "${originalIdea.name}".
                Hypothesis: ${originalIdea.hypothesis}.
                Rationale: ${originalIdea.rationale}.

                Generate an ALTERNATIVE A/B test idea for the same objective or topic.
                It should be different but equally high-impact.`,
                },
              ],
            },
          ],
          config: {
            thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL },
            systemInstruction: ITERATE_SYSTEM_INSTRUCTION,
            responseMimeType: "application/json",
            responseSchema: iterateResponseSchema,
          },
        }),
      );

      const duration = Date.now() - startTime;
      console.log(`>>> AI ITERATION COMPLETED in ${duration}ms`);

      const text = response.text;
      if (!text) {
        throw new Error(
          "The AI failed to generate an alternative idea. Please try again.",
        );
      }

      return JSON.parse(text);
    },
  };
}
