import { GoogleGenAI } from "@google/genai";
import { callWithRetry } from "../../cro/shared/call-with-retry.js";

export const DEFAULT_VARIATION_MODEL = "gemini-3.1-flash-image-preview";

const MAX_ATTEMPTS = 3;
const TIMEOUT_MS = 5 * 60 * 1000;

/** Retry config — exported with setter for test override. */
const retryConfig = { baseDelayMs: 2_000 };
export function _setBaseDelayMs(ms: number): void {
  retryConfig.baseDelayMs = ms;
}

export interface VariationResult {
  readonly hypothesis: string;
  readonly imageBase64: string;
}

/** Retry only on transient Gemini errors — 503, 429, UNAVAILABLE, network. */
function isVariationRetryable(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return (
    msg.includes("503") ||
    msg.includes("429") ||
    msg.includes("UNAVAILABLE") ||
    msg.includes("fetch failed") ||
    /timed out/i.test(msg)
  );
}

const consoleLogger = {
  info: (m: string) => console.log(m),
  warning: (m: string) => console.warn(m),
  error: (m: string) => console.error(m),
};

/**
 * Generate a single A/B test variation image via Gemini.
 *
 * Wrapped in `callWithRetry` so each attempt has a hard 5-minute wall-clock
 * budget (Node fetch's default ~5min socket timeout was previously the only
 * thing stopping a hung connection from blocking the pipeline forever).
 * Retries up to 3 times on 503 / 429 / UNAVAILABLE / fetch-failed / timeout.
 */
export async function generateVariation(
  client: GoogleGenAI,
  model: string,
  base64: string,
  mimeType: string,
  hypothesis: string,
  businessContext?: string,
): Promise<VariationResult> {
  // Backoffs derived from retryConfig.baseDelayMs so tests can zero them.
  const backoffMs = [
    retryConfig.baseDelayMs,
    retryConfig.baseDelayMs * 2,
  ];

  return callWithRetry(
    async () => {
      const contextPreamble = businessContext
        ? `You are redesigning a section of a website for: ${businessContext}\n\n`
        : "";

      const response = await client.models.generateContent({
        model,
        contents: {
          parts: [
            { inlineData: { data: base64, mimeType } },
            {
              text: `${contextPreamble}Generate an A/B test variation of this website screenshot based on this hypothesis: "${hypothesis}". The output should be a high-quality visual representation of the changes. Focus on making the changes look professional and integrated into the existing design.`,
            },
          ],
        },
        config: { imageConfig: { imageSize: "1K" } },
      });

      const parts = response.candidates?.[0]?.content?.parts;
      if (parts) {
        for (const part of parts) {
          if (part.inlineData?.data) {
            return { hypothesis, imageBase64: part.inlineData.data };
          }
        }
      }
      throw new Error(
        `Gemini returned no image for hypothesis: "${hypothesis}"`,
      );
    },
    {
      label: `gemini-variation:${hypothesis.slice(0, 40)}`,
      timeoutMs: TIMEOUT_MS,
      maxAttempts: MAX_ATTEMPTS,
      backoffMs,
      isRetryable: isVariationRetryable,
      logger: consoleLogger,
    },
  );
}

/**
 * Generate variations for all hypotheses in parallel.
 */
export async function generateBatch(
  client: GoogleGenAI,
  model: string,
  base64: string,
  mimeType: string,
  hypotheses: readonly string[],
): Promise<readonly VariationResult[]> {
  const results = await Promise.all(
    hypotheses.map((h) =>
      generateVariation(client, model, base64, mimeType, h),
    ),
  );
  return results;
}

