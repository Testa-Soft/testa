/**
 * Cross-provider fallback for analytical CRO calls.
 *
 * When `LLM_FALLBACK_ENABLED=true` and Claude exhausts its retry budget
 * on a retryable failure (rate_limit / overloaded / timeout), this module
 * runs the same analytical request against Gemini-via-Vertex AI as a
 * second-attempt safety net. Default OFF — wire is in place so we can
 * flip it during an incident without code changes.
 *
 * Independence: this constructs its own `GoogleGenAI` instance via the
 * dual-mode factory rather than reusing the variation generator's
 * client. Image generation (Nano Banana) and analytical fallback are
 * separate concerns — coupling them would create load-bearing
 * dependencies between two unrelated subsystems.
 */

import type { z } from "zod";
import { createGeminiClient } from "../cro/shared/gemini.js";
import {
  callWithRetry,
  RetryExhaustedError,
} from "../cro/shared/call-with-retry.js";
import { withLlmCall } from "../observability/llm-instrument.js";
import { tryParseAndValidate } from "../cro/shared/claude-cro.js";
import { FALLBACK } from "../config.js";
import type { ImagePart } from "../cro/shared/types.js";

const FALLBACK_TIMEOUT_MS = 5 * 60 * 1000;
const FALLBACK_MAX_ATTEMPTS = 2;
const FALLBACK_BACKOFF_MS = [5_000];

const fallbackLogger = {
  info: (m: string) => console.log(m),
  warning: (m: string) => console.warn(m),
  error: (m: string) => console.error(m),
};

export interface GenerateWithGeminiOptions<T> {
  readonly system: string;
  readonly prompt: string;
  readonly imageParts: readonly ImagePart[];
  readonly schema: z.ZodType<T>;
  readonly schemaHint?: string;
  readonly normalize?: (parsed: Record<string, unknown>) => Record<string, unknown>;
}

export function isFallbackEnabled(): boolean {
  return FALLBACK.enabled;
}

/**
 * Returns true when the error indicates a retryable Anthropic
 * exhaustion that fallback might rescue (rate_limit, overloaded,
 * timeout). Plain logic errors / 4xx / schema failures shouldn't
 * trigger a fallback — same input on a different provider won't help.
 */
export function shouldFallbackForError(err: unknown): boolean {
  if (!(err instanceof RetryExhaustedError)) return false;
  const summary = err.attempts
    .map((a) => a.error)
    .join(" | ")
    .toLowerCase();
  return (
    summary.includes("429") ||
    summary.includes("rate limit") ||
    summary.includes("rate_limit") ||
    summary.includes("503") ||
    summary.includes("overloaded") ||
    summary.includes("unavailable") ||
    summary.includes("timed out") ||
    summary.includes("etimedout")
  );
}

/**
 * Run a generate-with-Gemini call mirroring `generateWithClaude`'s
 * contract: vision-aware structured generation with schema validation.
 * Returns the parsed/validated `T` on success.
 */
export async function generateWithGeminiVertex<T>(
  opts: GenerateWithGeminiOptions<T>,
): Promise<T> {
  const client = createGeminiClient();
  const model = FALLBACK.geminiModel;

  const imageInlineParts = opts.imageParts.map((p) => ({
    inlineData: {
      data: p.inlineData.data,
      mimeType: p.inlineData.mimeType,
    },
  }));

  const schemaInstruction = opts.schemaHint
    ? `\n\nYou MUST respond with a single JSON object using EXACTLY this structure (no wrapper keys, no renaming):\n${opts.schemaHint}`
    : "";

  const promptText = `${opts.prompt}${schemaInstruction}\n\nRespond ONLY with valid JSON matching the required schema. No markdown, no code blocks, no explanation.`;

  const response = await callWithRetry(
    () =>
      withLlmCall(
        { provider: "gemini", model, op: "fallback.generate" },
        () =>
          client.models.generateContent({
            model,
            contents: [
              {
                role: "user",
                parts: [...imageInlineParts, { text: promptText }],
              },
            ],
            config: {
              systemInstruction: opts.system,
            },
          }),
      ),
    {
      label: `gemini-vertex:${model}:fallback.generate`,
      timeoutMs: FALLBACK_TIMEOUT_MS,
      maxAttempts: FALLBACK_MAX_ATTEMPTS,
      backoffMs: FALLBACK_BACKOFF_MS,
      logger: fallbackLogger,
    },
  );

  const parts = response.candidates?.[0]?.content?.parts ?? [];
  const responseText = parts
    .map((p) => p.text ?? "")
    .filter(Boolean)
    .join("\n");

  if (!responseText.trim()) {
    throw new Error("Gemini fallback returned empty response");
  }

  const result = tryParseAndValidate(
    responseText,
    opts.schema,
    "gemini-vertex-fallback",
    opts.normalize,
  );
  if ("data" in result) return result.data;

  throw new Error(
    `Gemini fallback schema validation failed: ${result.error}`,
  );
}
