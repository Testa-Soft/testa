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
import { FALLBACK, MODELS } from "../config.js";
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
  /**
   * Per-call Gemini model override. Lets the provider-override path pin
   * different models per CRO step (idea-gen vs roadmap) instead of one
   * global model. Falls back to `FALLBACK.geminiModel` when unset.
   */
  readonly model?: string;
  /**
   * Backup model retried when the primary call fails outright. Defaults to
   * `MODELS.geminiBackup`. Set to the same value as `model` (or empty) to
   * disable the backup retry for a call.
   */
  readonly fallbackModel?: string;
  /**
   * Optional observability tags so a Gemini call made on behalf of a specific
   * CRO step (e.g. competitive-researcher) is attributable in the console
   * instead of collapsing into a generic `cro.generate`. When unset, behavior
   * is unchanged. `auditId`/`jobId` are still filled from the ambient context.
   */
  readonly op?: string;
  readonly taskName?: string;
  readonly promptName?: string;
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
 * contract: vision-aware structured generation with schema validation
 * AND a text-only repair pass when the primary response misses fields.
 *
 * Recovery cascade:
 *  1. Primary multimodal Gemini call → parse + Zod validate
 *  2. If schema fails: text-only Gemini "repair" call (broken JSON +
 *     Zod errors + schemaHint) — same fix path as the Claude flow
 *  3. If repair fails: throw
 *
 * Without step 2, Gemini Pro silently dropping optional-ish fields
 * (e.g. visual-analyst's `summary`) would fail every call site that
 * uses a strict schema. The repair pass is cheap (no images) and
 * recovers ~all of those cases.
 */
export async function generateWithGeminiVertex<T>(
  opts: GenerateWithGeminiOptions<T>,
): Promise<T> {
  const primaryModel = opts.model ?? FALLBACK.geminiModel;
  const backupModel = opts.fallbackModel ?? MODELS.geminiBackup;

  try {
    return await generateGeminiOnce(opts, primaryModel);
  } catch (err) {
    // Backup-model retry: when the primary model fails outright (throttled,
    // overloaded after retries, unavailable, or a persistent schema/repair
    // failure), re-run the whole call once on a known-good backup model.
    // Skipped when no distinct backup is configured.
    if (!backupModel || backupModel === primaryModel) throw err;
    console.warn(
      `[gemini-vertex] primary model "${primaryModel}" failed (${
        err instanceof Error ? err.message : String(err)
      }) — retrying once on backup model "${backupModel}"`,
    );
    return await generateGeminiOnce(opts, backupModel);
  }
}

async function generateGeminiOnce<T>(
  opts: GenerateWithGeminiOptions<T>,
  model: string,
): Promise<T> {
  const client = createGeminiClient();

  const imageInlineParts = opts.imageParts.map((p) => ({
    inlineData: {
      data: p.inlineData.data,
      mimeType: p.inlineData.mimeType,
    },
  }));

  const schemaInstruction = opts.schemaHint
    ? `\n\nYou MUST respond with a single JSON object using EXACTLY this structure (no wrapper keys, no renaming). EVERY field listed below is REQUIRED — do not omit any:\n${opts.schemaHint}`
    : "";

  const promptText = `${opts.prompt}${schemaInstruction}\n\nRespond ONLY with valid JSON matching the required schema. No markdown, no code blocks, no explanation.`;

  // ── Step 1: primary multimodal call ──
  const response = await callWithRetry(
    () =>
      withLlmCall(
        {
          provider: "gemini",
          model,
          op: opts.op ?? "cro.generate",
          ...(opts.taskName ? { taskName: opts.taskName } : {}),
          ...(opts.promptName ? { promptName: opts.promptName } : {}),
        },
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
      label: `gemini-vertex:${model}:cro.generate`,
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
    throw new Error("Gemini returned empty response");
  }

  const primary = tryParseAndValidate(
    responseText,
    opts.schema,
    "gemini-vertex",
    opts.normalize,
  );
  if ("data" in primary) return primary.data;

  console.warn(
    `[gemini-vertex:${model}] Step 1 FAILED schema validation — ${primary.error}. Attempting repair...`,
  );

  // ── Step 2: text-only repair pass ──
  // No images, no system prompt drift — just hand Gemini the broken JSON
  // + the Zod errors + the canonical schema and ask for a fix. Mirrors
  // the Claude repair logic in claude-cro.ts.
  if (!opts.schemaHint) {
    throw new Error(
      `Gemini schema validation failed and no schemaHint provided for repair: ${primary.error}`,
    );
  }

  const repairPrompt = `The following JSON response has validation errors. Fix it to match the required schema EXACTLY.

VALIDATION ERRORS:
${primary.error}

REQUIRED SCHEMA (every listed field is REQUIRED — do not omit):
${opts.schemaHint}

BROKEN JSON:
${primary.rawJson ?? responseText}

Return ONLY the fixed JSON. No explanation, no markdown, no code blocks.`;

  const repairResponse = await callWithRetry(
    () =>
      withLlmCall(
        {
          provider: "gemini",
          model,
          op: opts.op ? `${opts.op}.repair` : "cro.repair",
          ...(opts.taskName ? { taskName: opts.taskName } : {}),
          ...(opts.promptName ? { promptName: opts.promptName } : {}),
        },
        () =>
          client.models.generateContent({
            model,
            contents: [{ role: "user", parts: [{ text: repairPrompt }] }],
            config: {
              systemInstruction:
                "You are a JSON repair assistant. Fix the JSON to match the required schema exactly. Return ONLY valid JSON.",
            },
          }),
      ),
    {
      label: `gemini-vertex:${model}:cro.repair`,
      timeoutMs: FALLBACK_TIMEOUT_MS,
      maxAttempts: FALLBACK_MAX_ATTEMPTS,
      backoffMs: FALLBACK_BACKOFF_MS,
      logger: fallbackLogger,
    },
  );

  const repairText = (repairResponse.candidates?.[0]?.content?.parts ?? [])
    .map((p) => p.text ?? "")
    .filter(Boolean)
    .join("\n");

  if (!repairText.trim()) {
    throw new Error(
      `Gemini repair returned empty response; primary error: ${primary.error}`,
    );
  }

  const repaired = tryParseAndValidate(
    repairText,
    opts.schema,
    "gemini-vertex-repair",
    opts.normalize,
  );
  if ("data" in repaired) {
    console.log(`[gemini-vertex:${model}] Step 2 SUCCESS — repair fixed schema`);
    return repaired.data;
  }

  throw new Error(
    `Gemini schema validation failed after repair: primary=[${primary.error}] repair=[${repaired.error}]`,
  );
}
