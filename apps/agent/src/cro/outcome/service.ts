/**
 * Outcome analysis service — interprets A/B test results via Claude Haiku.
 *
 * Migrated from Gemini Flash → Claude Haiku as part of the Gemini exit.
 * Returns plain text interpretation (no structured schema), so this uses
 * the Anthropic SDK directly rather than generateWithClaude (which is
 * schema-bound).
 */

import type Anthropic from "@anthropic-ai/sdk";
import {
  buildOutcomeSystemPrompt,
  buildOutcomeUserPrompt,
} from "../shared/prompts.js";
import { withLlmCall } from "../../observability/llm-instrument.js";
import { callWithRetry } from "../shared/call-with-retry.js";
import { MODELS } from "../../config.js";
import type { ImagePart } from "../shared/types.js";

const claudeLogger = {
  info: (m: string) => console.log(m),
  warning: (m: string) => console.warn(m),
  error: (m: string) => console.error(m),
};

const TIMEOUT_MS = 60_000;
const MAX_ATTEMPTS = 2;
const BACKOFF_MS = [5_000];
const MAX_TOKENS = 1024;

export interface OutcomeService {
  analyze(
    idea: { name: string; hypothesis: string },
    outcome: "win" | "loss" | "inconclusive",
    images?: readonly ImagePart[],
  ): Promise<{ interpretation: string }>;
}

function toImageBlocks(
  imageParts: readonly ImagePart[],
): Anthropic.Messages.ImageBlockParam[] {
  return imageParts.map((part) => ({
    type: "image" as const,
    source: {
      type: "base64" as const,
      media_type: part.inlineData.mimeType as
        | "image/jpeg"
        | "image/png"
        | "image/gif"
        | "image/webp",
      data: part.inlineData.data,
    },
  }));
}

export function createOutcomeService(anthropic: Anthropic): OutcomeService {
  const promptNameFor = (outcome: "win" | "loss" | "inconclusive") =>
    `outcome.${outcome}.system`;

  return {
    async analyze(idea, outcome, images = []) {
      const systemPrompt = buildOutcomeSystemPrompt(outcome);
      const userPrompt = buildOutcomeUserPrompt(
        idea.name,
        idea.hypothesis,
        outcome,
      );

      console.log(
        `>>> STARTING AI OUTCOME ANALYSIS with model: ${MODELS.claudeHaiku}`,
      );
      const startTime = Date.now();

      const userContent: Anthropic.Messages.ContentBlockParam[] = [
        ...toImageBlocks(images),
        { type: "text", text: userPrompt },
      ];

      const response = await callWithRetry(
        () =>
          withLlmCall(
            {
              provider: "claude",
              model: MODELS.claudeHaiku,
              op: "outcome.analyze",
              promptName: promptNameFor(outcome),
              taskName: "outcome",
              input: {
                system: systemPrompt,
                prompt: userPrompt,
                maxTokens: MAX_TOKENS,
                imageCount: images.length,
              },
            },
            () =>
              anthropic.messages.create({
                model: MODELS.claudeHaiku,
                max_tokens: MAX_TOKENS,
                system: systemPrompt,
                messages: [{ role: "user", content: userContent }],
              }),
          ),
        {
          label: `claude:${MODELS.claudeHaiku}:outcome.analyze`,
          timeoutMs: TIMEOUT_MS,
          maxAttempts: MAX_ATTEMPTS,
          backoffMs: BACKOFF_MS,
          logger: claudeLogger,
        },
      );

      const interpretation = response.content
        .filter((b): b is Anthropic.Messages.TextBlock => b.type === "text")
        .map((b) => b.text)
        .join("\n");

      console.log(
        `>>> AI OUTCOME ANALYSIS COMPLETED in ${Date.now() - startTime}ms`,
      );

      return { interpretation };
    },
  };
}
