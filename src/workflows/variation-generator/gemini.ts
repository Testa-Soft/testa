import { GoogleGenAI } from "@google/genai";

export const DEFAULT_VARIATION_MODEL = "gemini-3.1-flash-image-preview";

const MAX_ATTEMPTS = 3;

/** Retry config — exported with setter for test override. */
const retryConfig = { baseDelayMs: 2_000 };
export function _setBaseDelayMs(ms: number): void {
  retryConfig.baseDelayMs = ms;
}

export interface VariationResult {
  readonly hypothesis: string;
  readonly imageBase64: string;
}

/**
 * Generate a single A/B test variation image via Gemini.
 * Retries up to 3 times on 503/429 with exponential backoff (2s → 4s → 8s).
 */
export async function generateVariation(
  client: GoogleGenAI,
  model: string,
  base64: string,
  mimeType: string,
  hypothesis: string,
  businessContext?: string,
): Promise<VariationResult> {
  let attempts = 0;

  while (true) {
    try {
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
    } catch (err: unknown) {
      const msg =
        err instanceof Error ? err.message : String(err);
      const isRetryable =
        msg.includes("503") ||
        msg.includes("429") ||
        msg.includes("UNAVAILABLE");

      attempts++;
      if (isRetryable && attempts < MAX_ATTEMPTS) {
        await delay(retryConfig.baseDelayMs * Math.pow(2, attempts - 1));
        continue;
      }
      throw err;
    }
  }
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

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
