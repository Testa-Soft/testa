/**
 * Shared retry/backoff + structured-output harness for single-shot
 * Anthropic tool-use calls (classification, analysis, etc.).
 *
 * Callers supply a `ScoutSpec<T>` describing the tool definition,
 * system prompt, Zod schema, and an empty-fallback factory. The harness:
 *
 *   1. Sends a single `messages.create` request with
 *      `tool_choice: { type: "tool", name }` to force structured output.
 *   2. Extracts the tool_use block and parses it against the Zod schema.
 *   3. On schema failure or missing tool block, returns the empty fallback.
 *   4. On 429/529 rate limits, retries with exponential backoff up to
 *      MAX_RETRIES. On any other error or exhausted retries, returns the
 *      empty fallback.
 *
 * The harness NEVER throws — callers handle empty inputs correctly,
 * so a degraded output degrades one slice of the analysis rather than
 * failing the whole pipeline.
 *
 * Silent-failure paths emit a one-shot `console.warn` per (toolName,
 * category) pair so a regression like "missing ANTHROPIC_API_KEY" can't
 * quietly turn every page into zero-signal output. See `warnOnce` and
 * the `warnedKeys` dedupe set below.
 */
import type Anthropic from "@anthropic-ai/sdk";
import type { z } from "zod";
import type { PageSnapshot } from "../types.js";

export const MAX_SCOUT_RETRIES = 5;
const DEFAULT_MAX_TOKENS = 1024;

// ─── Loud-fail bookkeeping ───
//
// Module-level Set so we warn at most once per (toolName, category)
// for the lifetime of the process. Tests should call
// `_resetWarnedKeysForTests()` between cases.
type SilentFailureCategory =
  | "no-tool-block"
  | "schema-parse"
  | "caught-error"
  | "retries-exhausted";

const warnedKeys = new Set<string>();

function warnOnce(
  toolName: string,
  category: SilentFailureCategory,
  detail: string,
): void {
  const key = `${toolName}:${category}`;
  if (warnedKeys.has(key)) return;
  warnedKeys.add(key);
  // eslint-disable-next-line no-console
  console.warn(
    `[scout:${toolName}] ${category}: ${detail} — returning empty fallback`,
  );
}

/**
 * Clear the warn-once dedupe set. ONLY for tests — never call this
 * from production code. Kept underscore-prefixed and exported so test
 * files can guarantee isolation between cases without reaching into
 * module internals.
 */
export function _resetWarnedKeysForTests(): void {
  warnedKeys.clear();
}

export interface ScoutSpec<T, Input = PageSnapshot> {
  /** Anthropic tool name (snake_case). */
  readonly toolName: string;
  /** Short description shown in the tool definition. */
  readonly toolDescription: string;
  /** JSON Schema (`input_schema`) for the Anthropic tool. */
  readonly inputSchema: object;
  /** System prompt — single-purpose, ~10-20 lines. */
  readonly systemPrompt: string;
  /** Zod schema used to validate the LLM's tool input. */
  readonly schema: z.ZodType<T>;
  /** Factory for the empty-fallback output on any failure path. */
  readonly emptyFallback: () => T;
  /**
   * Build the per-call user message from the typed input.
   */
  readonly buildUserMessage: (input: Input) => string;
  /** Optional max_tokens override (defaults to 1024). */
  readonly maxTokens?: number;
}

export interface RunScoutOptions {
  /** Injectable sleeper for tests; defaults to setTimeout-based sleep. */
  readonly sleep?: (ms: number) => Promise<void>;
  /** Injectable backoff calculator (ms). Defaults to exponential. */
  readonly backoffMs?: (attempt: number) => number;
  /** Max retries override (defaults to MAX_SCOUT_RETRIES). */
  readonly maxRetries?: number;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function defaultBackoff(attempt: number): number {
  // 1st retry 4s, 2nd 8s, 3rd 16s, 4th 32s, 5th 60s (capped)
  return Math.min(60_000, Math.pow(2, attempt + 2) * 1000);
}

/**
 * Execute one structured-output call. Never throws — always resolves
 * to T (either parsed or the spec's empty fallback).
 */
export async function runScout<T, Input = PageSnapshot>(
  spec: ScoutSpec<T, Input>,
  input: Input,
  client: Anthropic,
  model: string,
  options: RunScoutOptions = {},
): Promise<T> {
  const sleep = options.sleep ?? defaultSleep;
  const backoffMs = options.backoffMs ?? defaultBackoff;
  const maxRetries = options.maxRetries ?? MAX_SCOUT_RETRIES;

  const userMessage = spec.buildUserMessage(input);

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const response = await client.messages.create({
        model,
        max_tokens: spec.maxTokens ?? DEFAULT_MAX_TOKENS,
        system: spec.systemPrompt,
        tools: [
          {
            name: spec.toolName,
            description: spec.toolDescription,
            // Anthropic SDK types for input_schema are strict; we always
            // supply a valid JSON Schema object here.
            input_schema:
              spec.inputSchema as unknown as import("@anthropic-ai/sdk/resources/messages.js").Tool.InputSchema,
          },
        ],
        tool_choice: { type: "tool", name: spec.toolName },
        messages: [{ role: "user", content: userMessage }],
      });

      const toolBlock = response.content.find(
        (block) => block.type === "tool_use",
      );
      if (!toolBlock || toolBlock.type !== "tool_use") {
        const contentTypes = response.content
          .map((block) => block.type)
          .join(",");
        warnOnce(
          spec.toolName,
          "no-tool-block",
          `model returned no tool_use block (content types: [${contentTypes}])`,
        );
        return spec.emptyFallback();
      }

      const parsed = spec.schema.safeParse(toolBlock.input);
      if (!parsed.success) {
        const firstIssue = parsed.error.issues[0];
        const issueDetail = firstIssue
          ? `${firstIssue.path.join(".") || "<root>"}: ${firstIssue.message}`
          : "unknown parse error";
        warnOnce(spec.toolName, "schema-parse", issueDetail);
        return spec.emptyFallback();
      }

      return parsed.data;
    } catch (err) {
      const status =
        (err as { status?: number })?.status ??
        (err as { error?: { status?: number } })?.error?.status;
      const isRetryable = status === 429 || status === 529;
      if (isRetryable && attempt < maxRetries) {
        // eslint-disable-next-line no-console
        console.log(
          `Scout ${spec.toolName} rate-limited (${status}), retrying in ${backoffMs(attempt) / 1000}s (attempt ${attempt + 1}/${maxRetries})`,
        );
        await sleep(backoffMs(attempt));
        continue;
      }
      if (isRetryable) {
        warnOnce(
          spec.toolName,
          "retries-exhausted",
          `status=${status} after ${maxRetries} retries`,
        );
      } else {
        const errName =
          (err as { name?: string })?.name ??
          (err as { constructor?: { name?: string } })?.constructor?.name ??
          "Error";
        const firstLine = String((err as { message?: string })?.message ?? err)
          .split("\n")[0]
          ?.slice(0, 200);
        const statusPart = status !== undefined ? ` (status=${status})` : "";
        warnOnce(
          spec.toolName,
          "caught-error",
          `${errName}${statusPart}: ${firstLine}`,
        );
      }
      return spec.emptyFallback();
    }
  }

  return spec.emptyFallback();
}
