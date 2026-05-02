/**
 * Outcome analysis service — interprets A/B test results via Gemini.
 */

import type { GoogleGenAI } from "@google/genai";
import { withRetry } from "../shared/gemini.js";
import {
  buildOutcomeSystemPrompt,
  buildOutcomeUserPrompt,
} from "../shared/prompts.js";
import { MODELS } from "../../config.js";
import type { ImagePart } from "../shared/types.js";

export interface OutcomeService {
  analyze(
    idea: { name: string; hypothesis: string },
    outcome: "win" | "loss" | "inconclusive",
    images?: readonly ImagePart[],
  ): Promise<{ interpretation: string }>;
}

export function createOutcomeService(ai: GoogleGenAI): OutcomeService {
  return {
    async analyze(idea, outcome, images = []) {
      const systemPrompt = buildOutcomeSystemPrompt(outcome);
      const userPrompt = buildOutcomeUserPrompt(
        idea.name,
        idea.hypothesis,
        outcome,
      );

      console.log(
        `>>> STARTING AI OUTCOME ANALYSIS with model: ${MODELS.geminiFlash}`,
      );
      const startTime = Date.now();

      const response = await withRetry(() =>
        ai.models.generateContent({
          model: MODELS.geminiFlash,
          contents: [
            {
              parts: [...(images as ImagePart[]), { text: userPrompt }],
            },
          ],
          config: {
            systemInstruction: systemPrompt,
          },
        }),
      );

      const duration = Date.now() - startTime;
      console.log(`>>> AI OUTCOME ANALYSIS COMPLETED in ${duration}ms`);

      return { interpretation: response.text ?? "" };
    },
  };
}
