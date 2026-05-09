/**
 * Gemini client factory — kept after the Gemini exit only because the
 * variation-generator still uses it for image generation (Imagen / Nano
 * Banana). All analytical paths run on Claude.
 *
 * Dual-mode:
 *   - "vertex" routes through Vertex AI Express Mode using
 *     `GEMINI_VERTEX_API_KEY` (an `AQ.…` API key, NOT a service-account
 *     JSON / ADC flow). Vertex has separate per-project quota that scales
 *     independently of the public Gemini API and avoids peak-hour
 *     congestion.
 *   - "direct" routes through the public Gemini API using
 *     `GEMINI_API_KEY_NEW`. Kept as the fallback so the migration is
 *     reversible by clearing the Vertex env var.
 *
 * Default mode is `vertex` when `GEMINI_VERTEX_API_KEY` is set, else
 * `direct`. Pass `mode` explicitly to override.
 */

import { GoogleGenAI } from "@google/genai";

export type GeminiMode = "direct" | "vertex";

export interface GeminiClientOptions {
  readonly mode?: GeminiMode;
  /** Overrides env-var lookup. Mode-appropriate (Vertex Express vs direct). */
  readonly apiKey?: string;
}

/**
 * Returns true when at least one Gemini-capable credential is present in
 * env. Use this as the gate for whether to wire up the variation
 * generator at all — `createGeminiClient()` itself throws when neither
 * mode has credentials, which would crash startup.
 */
export function isGeminiConfigured(): boolean {
  return Boolean(
    process.env["GEMINI_VERTEX_API_KEY"]?.trim() ||
      process.env["GEMINI_API_KEY_NEW"]?.trim() ||
      process.env["GEMINI_API_KEY"]?.trim(),
  );
}

export function createGeminiClient(
  opts: GeminiClientOptions = {},
): GoogleGenAI {
  const vertexKey = process.env["GEMINI_VERTEX_API_KEY"]?.trim();
  const mode: GeminiMode = opts.mode ?? (vertexKey ? "vertex" : "direct");

  if (mode === "vertex") {
    const apiKey = opts.apiKey ?? vertexKey;
    if (!apiKey) {
      throw new Error(
        "GEMINI_VERTEX_API_KEY required for Vertex mode. Set the env var or pass opts.apiKey.",
      );
    }
    return new GoogleGenAI({ apiKey, vertexai: true });
  }

  const directKey =
    opts.apiKey ??
    process.env["GEMINI_API_KEY_NEW"]?.trim() ??
    process.env["GEMINI_API_KEY"]?.trim();
  if (!directKey) {
    throw new Error(
      "GEMINI_API_KEY_NEW required for direct mode. Set the env var or pass opts.apiKey.",
    );
  }
  return new GoogleGenAI({ apiKey: directKey });
}

export type { GoogleGenAI };
