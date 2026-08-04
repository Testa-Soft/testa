import { GoogleGenAI } from "@google/genai";
import { callWithRetry } from "../../cro/shared/call-with-retry.js";
import { pLimit } from "../funnel-crawl/crawler/async-utils.js";
import { VARIATION } from "../../config.js";

// Image-generation model for A/B variations. `gemini-3.1-flash-image-preview`
// is NOT in the Vertex Express catalog (404 "model not found"), which silently
// zeroed out every variation (0/N generated). `gemini-2.5-flash-image` (Nano
// Banana) is the available equivalent that Express serves. Overridable via
// `MODEL_GEMINI_VARIATION` so the model can be re-pointed with a secret flip
// (e.g. to a 3.x image model once it's provisioned via the service-account path).
export const DEFAULT_VARIATION_MODEL =
  process.env["MODEL_GEMINI_VARIATION"] ?? "gemini-2.5-flash-image";

// Aggressive retry budget for variation generation. Vertex Express RPM
// resets every minute, so 60s backoffs let us ride out quota throttling
// without giving up. With MAX_ATTEMPTS=6 + the [10,20,40,60,60]s schedule,
// a single variation can recover from up to ~3.5 minutes of continuous
// quota exhaustion before exhausting — comfortably long enough to outlast
// a per-minute quota window.
const MAX_ATTEMPTS = 6;
const TIMEOUT_MS = 5 * 60 * 1000;
const BASE_BACKOFFS_MS = [10_000, 20_000, 40_000, 60_000, 60_000] as const;
/** Jitter ±20% on each retry to avoid thundering-herd when many variations
 *  all hit a quota window simultaneously. */
const JITTER_RATIO = 0.2;

const retryConfig = { baseDelayMs: 2_000 };
export function _setBaseDelayMs(ms: number): void {
  retryConfig.baseDelayMs = ms;
}

export interface VariationResult {
  readonly hypothesis: string;
  readonly imageBase64: string;
}

function isVariationRetryable(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return (
    msg.includes("503") ||
    msg.includes("429") ||
    msg.includes("UNAVAILABLE") ||
    msg.includes("RESOURCE_EXHAUSTED") ||
    msg.includes("fetch failed") ||
    /timed out/i.test(msg)
  );
}

/** Add ±JITTER_RATIO uniform jitter to each backoff. Tests with
 *  `_setBaseDelayMs(0)` skip jitter entirely. */
function jitteredBackoffs(): readonly number[] {
  if (retryConfig.baseDelayMs === 0) {
    return BASE_BACKOFFS_MS.map(() => 0);
  }
  return BASE_BACKOFFS_MS.map((base) => {
    const jitter = base * JITTER_RATIO * (Math.random() * 2 - 1);
    return Math.max(0, Math.round(base + jitter));
  });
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
 * budget. Retries up to 3 times on 503 / 429 / UNAVAILABLE / fetch-failed /
 * timeout. The contents payload uses the explicit-role form
 * (`[{ role: "user", parts: [...] }]`) which Vertex AI requires; the direct
 * Gemini API also accepts it, so the same shape works in both modes.
 */
export async function generateVariation(
  client: GoogleGenAI,
  model: string,
  base64: string,
  mimeType: string,
  hypothesis: string,
  businessContext?: string,
): Promise<VariationResult> {
  // Per-call jittered backoff so concurrent failed variations don't all
  // wake up at the exact same retry tick (thundering-herd → quota
  // re-exhaustion). When tests zero out baseDelayMs, jitter is also 0.
  const backoffMs =
    retryConfig.baseDelayMs === 0
      ? [0, 0, 0, 0, 0]
      : jitteredBackoffs();

  return callWithRetry(
    async () => {
      const contextPreamble = businessContext
        ? `You are redesigning a section of a website for: ${businessContext}\n\n`
        : "";

      const response = await client.models.generateContent({
        model,
        contents: [
          {
            role: "user",
            parts: [
              { inlineData: { data: base64, mimeType } },
              {
                text: `${contextPreamble}Generate an A/B test variation of this website screenshot based on this hypothesis: "${hypothesis}". The output should be a high-quality visual representation of the changes. Focus on making the changes look professional and integrated into the existing design.`,
              },
            ],
          },
        ],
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
 * Generate variations for all hypotheses with bounded concurrency. Capped
 * at `VARIATION.concurrency` (default 2) — peak-hour congestion penalises
 * unbounded parallelism on the image-generation endpoints, so a small cap
 * usually finishes the batch faster than firing all at once.
 */
export async function generateBatch(
  client: GoogleGenAI,
  model: string,
  base64: string,
  mimeType: string,
  hypotheses: readonly string[],
): Promise<readonly VariationResult[]> {
  const tasks = hypotheses.map(
    (h) => () => generateVariation(client, model, base64, mimeType, h),
  );
  return pLimit(VARIATION.concurrency, tasks);
}
