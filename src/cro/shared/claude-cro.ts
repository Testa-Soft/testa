/**
 * Claude AI wrapper for CRO analysis/roadmap generation with vision support.
 *
 * Recovery cascade:
 *  1. Claude generates JSON with schemaHint → extractJson → Zod validate
 *  2. If Zod fails: Claude "repair" call (text-only, cheap) with broken JSON + errors
 *  3. If repair fails and Gemini client provided: Gemini formats text → responseSchema
 *  4. If all fail: throw (service-level Gemini fallback catches it)
 */

import type Anthropic from "@anthropic-ai/sdk";
import type { GoogleGenAI } from "@google/genai";
import type { z } from "zod";
import { extractJson } from "../../ai/claude-client.js";
import { withRetry } from "./gemini.js";
import { callWithRetry } from "./call-with-retry.js";
import { withLlmCall } from "../../observability/llm-instrument.js";
import { MODELS } from "../../config.js";
import type { ImagePart } from "./types.js";

/** Hard cap per Anthropic call. Anthropic has no native AbortSignal support
 *  on `messages.create`, so a wrapper is the only thing standing between us
 *  and an indefinitely-hung pipeline. */
const CLAUDE_TIMEOUT_MS = 5 * 60 * 1000;
const CLAUDE_MAX_ATTEMPTS = 3;
const CLAUDE_BACKOFF_MS = [10_000, 30_000];

const claudeLogger = {
  info: (m: string) => console.log(m),
  warning: (m: string) => console.warn(m),
  error: (m: string) => console.error(m),
};

const DEFAULT_CRO_MODEL = MODELS.claudeSonnet;
const DEFAULT_GEMINI_MODEL = MODELS.geminiFlash;

export interface GenerateWithClaudeOptions<T> {
  readonly model?: string;
  readonly system: string;
  readonly prompt: string;
  readonly imageParts: readonly ImagePart[];
  readonly maxTokens: number;
  readonly schema: z.ZodType<T>;
  /** JSON example showing exact field names/types Claude must use. Appended to the prompt. */
  readonly schemaHint?: string;
  /** Optional Gemini client for last-resort formatting fallback. */
  readonly gemini?: GoogleGenAI;
  /** Gemini Type-based response schema (required if gemini is provided). */
  readonly geminiResponseSchema?: Record<string, unknown>;
  /** Optional normalizer applied to parsed JSON before schema validation (handles field name mismatches). */
  readonly normalize?: (parsed: Record<string, unknown>) => Record<string, unknown>;
  /**
   * Optional observability passthrough. When `auditId` is set, every LLM
   * call this function makes (primary, repair, gemini-formatting) gets
   * persisted to `llm_call_log` for the operator console. `promptName`
   * lets the console link back to the prompt-override editor.
   */
  readonly observability?: {
    readonly auditId?: string;
    readonly jobId?: string;
    readonly taskName?: string;
    readonly promptName?: string;
  };
}

/** Convert ImagePart[] (Gemini format) to Anthropic ImageBlockParam[]. */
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

/** Try extractJson → Zod safeParse (with wrapper unwrap + optional normalizer). */
function tryParseAndValidate<T>(
  responseText: string,
  schema: z.ZodType<T>,
  label: string,
  normalize?: (parsed: Record<string, unknown>) => Record<string, unknown>,
): { data: T } | { error: string; rawJson?: string } {
  const jsonStr = extractJson(responseText);
  if (!jsonStr) {
    return { error: `No JSON found in ${label} response` };
  }

  try {
    const parsed = JSON.parse(jsonStr);

    // Try validation as-is first
    const directResult = schema.safeParse(parsed);
    if (directResult.success) {
      return { data: directResult.data };
    }

    // Try unwrapping single wrapper key (e.g. { "analysis": {...} } → inner object)
    const topKeys = Object.keys(parsed);
    if (
      topKeys.length === 1 &&
      typeof parsed[topKeys[0]!] === "object" &&
      parsed[topKeys[0]!] !== null &&
      !Array.isArray(parsed[topKeys[0]!])
    ) {
      console.log(`[CRO:${label}] Trying unwrapped single key: "${topKeys[0]}"`);
      const unwrapped = parsed[topKeys[0]!];
      const unwrappedResult = schema.safeParse(unwrapped);
      if (unwrappedResult.success) {
        return { data: unwrappedResult.data };
      }
    }

    // Try caller-provided normalizer (handles field name mismatches, multi-key wrappers, etc.)
    if (normalize) {
      console.log(`[CRO:${label}] Trying response normalization...`);
      const normalized = normalize(parsed);
      const normalizedResult = schema.safeParse(normalized);
      if (normalizedResult.success) {
        console.log(`[CRO:${label}] Normalization succeeded`);
        return { data: normalizedResult.data };
      }
      console.log(`[CRO:${label}] Normalization did not fix validation — continuing to repair`);
    }

    // All attempts failed — report the direct (non-unwrapped) error
    const errorSummary = directResult.error.issues
      .map((i) => `${i.path.join(".")}: ${i.message}`)
      .join("; ");
    return { error: errorSummary, rawJson: jsonStr };
  } catch (err) {
    return {
      error: err instanceof Error ? err.message : String(err),
      rawJson: jsonStr,
    };
  }
}

/**
 * Send a vision-capable structured generation request to Claude.
 *
 * Recovery cascade:
 *  1. Claude primary call (images + prompt + schemaHint) → extract + validate
 *  2. Claude repair call (text-only, cheap) — sends broken JSON + Zod errors back to Claude
 *  3. Gemini formatting (text-only, responseSchema) — if gemini client provided
 */
export async function generateWithClaude<T>(
  client: Anthropic,
  opts: GenerateWithClaudeOptions<T>,
): Promise<T> {
  const model = opts.model ?? DEFAULT_CRO_MODEL;

  const imageBlocks = toImageBlocks(opts.imageParts);

  const totalImageBytes = opts.imageParts.reduce(
    (sum, p) => sum + p.inlineData.data.length,
    0,
  );
  console.log(
    `[CRO:claude] Preparing request: model=${model}, images=${imageBlocks.length}, ` +
      `imagePayload=${(totalImageBytes / 1024).toFixed(0)}KB, maxTokens=${opts.maxTokens}, ` +
      `promptLen=${opts.prompt.length} chars`,
  );

  const schemaInstruction = opts.schemaHint
    ? `\n\nYou MUST respond with a single JSON object using EXACTLY this structure (no wrapper keys, no renaming):\n${opts.schemaHint}`
    : "";

  const userContent: Anthropic.Messages.ContentBlockParam[] = [
    ...imageBlocks,
    {
      type: "text" as const,
      text: `${opts.prompt}${schemaInstruction}\n\nRespond ONLY with valid JSON matching the required schema. No markdown, no code blocks, no explanation.`,
    },
  ];

  // ── Step 1: Primary Claude call (with images) ──
  console.log(`[CRO:claude] Step 1: Primary API request...`);
  const apiStart = Date.now();

  const response = await callWithRetry(
    () =>
      withLlmCall(
        {
          provider: "claude",
          model,
          op: "cro.generate",
          ...(opts.observability?.auditId
            ? { auditId: opts.observability.auditId }
            : {}),
          ...(opts.observability?.jobId
            ? { jobId: opts.observability.jobId }
            : {}),
          ...(opts.observability?.taskName
            ? { taskName: opts.observability.taskName }
            : {}),
          ...(opts.observability?.promptName
            ? { promptName: opts.observability.promptName }
            : {}),
          input: {
            system: opts.system,
            prompt: opts.prompt,
            schemaHint: opts.schemaHint,
            maxTokens: opts.maxTokens,
            imageCount: opts.imageParts.length,
          },
        },
        () =>
          client.messages.create({
            model,
            max_tokens: opts.maxTokens,
            system: opts.system,
            messages: [{ role: "user", content: userContent }],
          }),
      ),
    {
      label: `claude:${model}:cro.generate`,
      timeoutMs: CLAUDE_TIMEOUT_MS,
      maxAttempts: CLAUDE_MAX_ATTEMPTS,
      backoffMs: CLAUDE_BACKOFF_MS,
      logger: claudeLogger,
    },
  );

  const apiMs = Date.now() - apiStart;
  console.log(
    `[CRO:claude] API response received in ${apiMs}ms — ` +
      `inputTokens=${response.usage.input_tokens}, outputTokens=${response.usage.output_tokens}, ` +
      `stopReason=${response.stop_reason}`,
  );

  const textBlocks = response.content.filter(
    (b): b is Anthropic.Messages.TextBlock => b.type === "text",
  );
  const responseText = textBlocks.map((b) => b.text).join("\n");

  console.log(`[CRO:claude] Response text length: ${responseText.length} chars`);

  if (!responseText.trim()) {
    throw new Error("Claude returned empty response for CRO generation");
  }

  if (response.stop_reason === "max_tokens") {
    console.warn(
      `[CRO:claude] WARNING: Response truncated (stop_reason=max_tokens). ` +
        `Used ${response.usage.output_tokens}/${opts.maxTokens} output tokens. ` +
        `JSON will likely be malformed.`,
    );
  }

  // Try parsing the primary response
  const primaryResult = tryParseAndValidate(responseText, opts.schema, "claude", opts.normalize);
  if ("data" in primaryResult) {
    console.log(`[CRO:claude] Step 1 SUCCESS — schema validation passed`);
    return primaryResult.data;
  }

  console.warn(`[CRO:claude] Step 1 FAILED — ${primaryResult.error}`);

  // ── Step 2: Claude repair call (text-only, no images — cheap) ──
  if (opts.schemaHint) {
    console.log(`[CRO:claude] Step 2: Claude repair call (text-only)...`);
    const repairStart = Date.now();

    try {
      const repairResponse = await callWithRetry(
        () =>
          withLlmCall(
            { provider: "claude", model, op: "cro.repair" },
            () =>
              client.messages.create({
                model,
                max_tokens: Math.max(opts.maxTokens, 8192),
                system: "You are a JSON repair assistant. Fix the JSON to match the required schema exactly. Return ONLY valid JSON.",
                messages: [
                  {
                    role: "user",
                    content: `The following JSON response has validation errors. Fix it to match the required schema.

VALIDATION ERRORS:
${primaryResult.error}

REQUIRED SCHEMA:
${opts.schemaHint}

BROKEN JSON:
${primaryResult.rawJson ?? responseText}

Return ONLY the fixed JSON. No explanation, no markdown, no code blocks.`,
                  },
                ],
              }),
          ),
        {
          label: `claude:${model}:cro.repair`,
          timeoutMs: CLAUDE_TIMEOUT_MS,
          maxAttempts: CLAUDE_MAX_ATTEMPTS,
          backoffMs: CLAUDE_BACKOFF_MS,
          logger: claudeLogger,
        },
      );

      const repairMs = Date.now() - repairStart;
      const repairText = repairResponse.content
        .filter((b): b is Anthropic.Messages.TextBlock => b.type === "text")
        .map((b) => b.text)
        .join("\n");

      console.log(
        `[CRO:claude] Repair response in ${repairMs}ms — ` +
          `inputTokens=${repairResponse.usage.input_tokens}, outputTokens=${repairResponse.usage.output_tokens}`,
      );

      const repairResult = tryParseAndValidate(repairText, opts.schema, "claude-repair", opts.normalize);
      if ("data" in repairResult) {
        console.log(`[CRO:claude] Step 2 SUCCESS — repair fixed the schema`);
        return repairResult.data;
      }

      console.warn(`[CRO:claude] Step 2 FAILED — ${repairResult.error}`);
    } catch (repairErr) {
      console.warn(
        `[CRO:claude] Step 2 ERROR — repair call failed:`,
        repairErr instanceof Error ? repairErr.message : repairErr,
      );
    }
  }

  // ── Step 3: Gemini formatting (text-only, responseSchema — last resort) ──
  if (opts.gemini && opts.geminiResponseSchema) {
    console.log(`[CRO:claude] Step 3: Gemini formatting fallback (text-only)...`);
    const geminiStart = Date.now();

    try {
      const geminiResponse = await withRetry(
        () =>
          withLlmCall(
            { provider: "gemini", model: DEFAULT_GEMINI_MODEL, op: "cro.format_fallback" },
            () => opts.gemini!.models.generateContent({
            model: DEFAULT_GEMINI_MODEL,
            contents: [
              {
                parts: [
                  {
                    text: `Extract and structure the following expert analysis into the required JSON schema. Preserve ALL specific details, numbers, names, and recommendations. Do not summarize or omit information. If a required field cannot be filled, use a reasonable default (empty string for text, 0 for numbers).

SOURCE ANALYSIS:
---
${responseText}
---

Structure this into the required JSON format.`,
                  },
                ],
              },
            ],
            config: {
              responseMimeType: "application/json",
              responseSchema: opts.geminiResponseSchema,
            },
          }),
          ),
        3,
        2000,
      );

      const geminiMs = Date.now() - geminiStart;
      const geminiText = geminiResponse.text;
      console.log(`[CRO:claude] Gemini formatting response in ${geminiMs}ms`);

      if (geminiText) {
        const parsed = JSON.parse(geminiText);
        const geminiResult = opts.schema.safeParse(parsed);
        if (geminiResult.success) {
          console.log(`[CRO:claude] Step 3 SUCCESS — Gemini formatting fixed the schema`);
          return geminiResult.data;
        }
        console.warn(`[CRO:claude] Step 3 FAILED — Gemini output didn't pass Zod validation`);
      }
    } catch (geminiErr) {
      console.warn(
        `[CRO:claude] Step 3 ERROR — Gemini formatting failed:`,
        geminiErr instanceof Error ? geminiErr.message : geminiErr,
      );
    }
  }

  // All recovery steps failed
  throw new Error(
    `Claude CRO generation failed after all recovery steps. Last error: ${primaryResult.error}`,
  );
}
