/**
 * Claude AI wrapper for CRO analysis/roadmap generation with vision support.
 *
 * Recovery cascade:
 *  1. Claude generates JSON with schemaHint → extractJson → Zod validate
 *  2. If Zod fails: Claude "repair" call (text-only, cheap) with broken JSON + errors
 *  3. If repair fails: throw (the previous third-tier Gemini formatting
 *     fallback was removed during the Gemini exit — Claude's repair pass
 *     catches the cases that mattered, the third tier almost never fired).
 */

import type Anthropic from "@anthropic-ai/sdk";
import type { z } from "zod";
import { extractJson } from "../../ai/claude-client.js";
import { callWithRetry } from "./call-with-retry.js";
import { withLlmCall } from "../../observability/llm-instrument.js";
import { MODELS, CRO_PROVIDER } from "../../config.js";
import type { ImagePart } from "./types.js";
import {
  isFallbackEnabled,
  shouldFallbackForError,
  generateWithGeminiVertex,
} from "../../ai/fallback-router.js";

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

export interface GenerateWithClaudeOptions<T> {
  readonly model?: string;
  /**
   * Per-call Gemini model, used only when CRO_PROVIDER=gemini routes this
   * call to Vertex. Lets idea-gen and roadmap pin different Gemini models
   * (the POC recipe). Ignored on the Claude path. Defaults to
   * `FALLBACK.geminiModel` when unset.
   */
  readonly geminiModel?: string;
  readonly system: string;
  readonly prompt: string;
  readonly imageParts: readonly ImagePart[];
  readonly maxTokens: number;
  readonly schema: z.ZodType<T>;
  /** JSON example showing exact field names/types Claude must use. Appended to the prompt. */
  readonly schemaHint?: string;
  /** Optional normalizer applied to parsed JSON before schema validation (handles field name mismatches). */
  readonly normalize?: (parsed: Record<string, unknown>) => Record<string, unknown>;
  /**
   * Optional observability passthrough. When `auditId` is set, every LLM
   * call this function makes (primary + repair) gets persisted to
   * `llm_call_log` for the operator console. `promptName` lets the
   * console link back to the prompt-override editor.
   */
  readonly observability?: {
    readonly auditId?: string;
    readonly jobId?: string;
    readonly taskName?: string;
    readonly promptName?: string;
  };
  /**
   * When set, enables Claude extended thinking for this call.
   *
   * The model reasons internally for up to `budgetTokens` tokens before
   * generating the final response — this is the main structural advantage
   * of Gemini's `ThinkingLevel.MINIMAL` mode. Thinking tokens are
   * invisible in the output (filtered by the existing text-block filter)
   * but meaningfully improve idea quality by letting the model reject
   * obvious first-pass options before committing.
   *
   * Constraints:
   * - Requires `LLM_PROVIDER=direct` (Anthropic public API). The Bedrock
   *   SDK version in use does not support the `thinking` parameter.
   * - `budgetTokens` must be ≥ 1024 (Anthropic minimum).
   * - `max_tokens` is automatically bumped to `budgetTokens + 4096` when
   *   the caller's `maxTokens` would leave insufficient room for output.
   * - Silently skipped on the Gemini path (CRO_PROVIDER=gemini already
   *   runs via ThinkingLevel.MINIMAL natively).
   */
  readonly extendedThinking?: {
    readonly budgetTokens: number;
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
export function tryParseAndValidate<T>(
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
 */
export async function generateWithClaude<T>(
  client: Anthropic,
  opts: GenerateWithClaudeOptions<T>,
): Promise<T> {
  // Top-level provider override — CRO_LLM_PROVIDER=gemini routes the
  // entire CRO pipeline through Gemini-via-Vertex without ever calling
  // Claude. Same prompts, same schemas, same image payload — just a
  // different model behind the same contract. Lets us A/B the two
  // providers end-to-end on identical inputs by flipping one env var.
  if (CRO_PROVIDER === "gemini") {
    console.log(
      `[CRO:provider-override] CRO_LLM_PROVIDER=gemini — routing this call to Gemini-via-Vertex ` +
        `(prompt=${opts.prompt.length}c, images=${opts.imageParts.length})`,
    );
    return await generateWithGeminiVertex<T>({
      system: opts.system,
      prompt: opts.prompt,
      imageParts: opts.imageParts,
      schema: opts.schema,
      ...(opts.schemaHint !== undefined ? { schemaHint: opts.schemaHint } : {}),
      ...(opts.normalize !== undefined ? { normalize: opts.normalize } : {}),
      ...(opts.geminiModel !== undefined ? { model: opts.geminiModel } : {}),
    });
  }

  const model = opts.model ?? DEFAULT_CRO_MODEL;

  const imageBlocks = toImageBlocks(opts.imageParts);

  const totalImageBytes = opts.imageParts.reduce(
    (sum, p) => sum + p.inlineData.data.length,
    0,
  );

  // Extended thinking: when a budget is requested, bump max_tokens so there
  // is room for both the thinking scratchpad and the actual JSON output.
  // budget_tokens must be strictly less than max_tokens (Anthropic enforced).
  const thinkingBudget = opts.extendedThinking?.budgetTokens ?? 0;
  const effectiveMaxTokens =
    thinkingBudget > 0
      ? Math.max(opts.maxTokens, thinkingBudget + 4096)
      : opts.maxTokens;

  console.log(
    `[CRO:claude] Preparing request: model=${model}, images=${imageBlocks.length}, ` +
      `imagePayload=${(totalImageBytes / 1024).toFixed(0)}KB, maxTokens=${effectiveMaxTokens}` +
      (thinkingBudget > 0 ? ` (thinking budget=${thinkingBudget})` : "") +
      `, promptLen=${opts.prompt.length} chars`,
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

  let response: Awaited<ReturnType<typeof client.messages.create>>;
  try {
    response = await callWithRetry(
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
              maxTokens: effectiveMaxTokens,
              thinkingBudget: thinkingBudget > 0 ? thinkingBudget : undefined,
              imageCount: opts.imageParts.length,
            },
          },
          () => {
              // Build typed params object — spread of optional `thinking`
              // confuses the overload resolver, so we construct explicitly.
              const createParams: Anthropic.Messages.MessageCreateParamsNonStreaming = {
                model,
                max_tokens: effectiveMaxTokens,
                // Structured system blocks let Anthropic prompt caching pin
                // the system text across this PR's multi-call recovery
                // cascade and across audits running back-to-back within the
                // 5-minute cache window. Cache hits cost ~10% of normal
                // input tokens which materially shifts our input-TPM budget.
                system: [
                  {
                    type: "text" as const,
                    text: opts.system,
                    cache_control: { type: "ephemeral" as const },
                  },
                ],
                messages: [{ role: "user", content: userContent }],
              };

              // Extended thinking — only injected when caller requests it.
              // The model reasons internally for up to budgetTokens tokens
              // before generating; thinking blocks are filtered out by the
              // text-block extraction below (type === "text" filter).
              if (thinkingBudget > 0) {
                createParams.thinking = {
                  type: "enabled" as const,
                  budget_tokens: thinkingBudget,
                };
              }

              return client.messages.create(createParams);
            },
        ),
      {
        label: `claude:${model}:cro.generate`,
        timeoutMs: CLAUDE_TIMEOUT_MS,
        maxAttempts: CLAUDE_MAX_ATTEMPTS,
        backoffMs: CLAUDE_BACKOFF_MS,
        logger: claudeLogger,
      },
    );
  } catch (err) {
    // Cross-provider fallback: when LLM_FALLBACK_ENABLED=true and the
    // exhaustion was a retryable Anthropic capacity failure (rate_limit
    // / overloaded / timeout), retry the same analytical request
    // against Gemini-via-Vertex. Default OFF — wire is in place so we
    // can flip during an incident without redeploying.
    if (isFallbackEnabled() && shouldFallbackForError(err)) {
      console.warn(
        `[CRO:claude] Step 1 EXHAUSTED — falling back to Gemini via Vertex AI`,
      );
      return await generateWithGeminiVertex<T>({
        system: opts.system,
        prompt: opts.prompt,
        imageParts: opts.imageParts,
        schema: opts.schema,
        ...(opts.schemaHint !== undefined ? { schemaHint: opts.schemaHint } : {}),
        ...(opts.normalize !== undefined ? { normalize: opts.normalize } : {}),
      });
    }
    throw err;
  }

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
                // Same caching rationale as the primary call — the
                // repair system prompt is constant across every audit so
                // it lives in the cache for the full window.
                system: [
                  {
                    type: "text" as const,
                    text: "You are a JSON repair assistant. Fix the JSON to match the required schema exactly. Return ONLY valid JSON.",
                    cache_control: { type: "ephemeral" as const },
                  },
                ],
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

  // All recovery steps failed
  throw new Error(
    `Claude CRO generation failed after all recovery steps. Last error: ${primaryResult.error}`,
  );
}
