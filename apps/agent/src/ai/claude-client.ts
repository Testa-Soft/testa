import type Anthropic from "@anthropic-ai/sdk";
import type { z } from "zod";
import type { ToolRegistry } from "../tools/tool-registry.js";
import { AiError } from "../core/errors.js";
import { withLlmCall } from "../observability/llm-instrument.js";
import { MODELS } from "../config.js";
import {
  createAnthropicClient,
  type AnthropicProvider,
} from "./anthropic-provider.js";
import { callWithRetry } from "../cro/shared/call-with-retry.js";
import { createLogger } from "../logger.js";

const DEFAULT_MODEL = MODELS.claudeDefault;
const MAX_TOOL_ROUNDS = 20;

const CLAUDE_TIMEOUT_MS = 5 * 60 * 1000;
const CLAUDE_MAX_ATTEMPTS = 3;
const CLAUDE_BACKOFF_MS = [10_000, 30_000];

const log = createLogger("claude-client");
const retryLogger = {
  info: (m: string) => log.info(m),
  warning: (m: string) => log.warn(m),
  error: (m: string) => log.error(m),
};

export interface ClaudeClientOptions {
  readonly model?: string;
  readonly maxTokens?: number;
  readonly apiKey?: string;
  /**
   * Override the LLM_PROVIDER env-driven choice for this client. Use
   * `"direct"` to force the public Anthropic API (e.g. for the
   * funnel-crawl Haiku tool loop, which is less rate-pressured than CRO
   * synthesis and currently stays on direct quota).
   */
  readonly provider?: AnthropicProvider;
}

export interface ToolCallEvent {
  readonly round: number;
  readonly toolName: string;
  readonly input: unknown;
}

export interface ToolResultEvent {
  readonly round: number;
  readonly toolName: string;
  readonly durationMs: number;
  readonly isError: boolean;
}

export interface ApiCallEvent {
  readonly round: number;
  readonly durationMs: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
}

export interface RoundCompleteEvent {
  readonly round: number;
  readonly messages: Anthropic.Messages.MessageParam[];
  readonly response: {
    readonly content: Anthropic.Messages.ContentBlock[];
    readonly stopReason: string | null;
    readonly inputTokens: number;
    readonly outputTokens: number;
  };
  readonly durationMs: number;
}

export interface CompletionOptions {
  readonly system?: string;
  readonly tools?: ToolRegistry;
  readonly maxTokens?: number;
  readonly temperature?: number;
  readonly maxRounds?: number;
  /**
   * Maximum number of recent message pairs (assistant + tool_result)
   * to keep in the conversation. Older pairs are dropped to prevent
   * context growth from making each round slower and more expensive.
   * The initial user prompt is always preserved. Defaults to no limit.
   */
  readonly contextWindow?: number;
  readonly onToolCall?: (event: ToolCallEvent) => void;
  readonly onToolResult?: (event: ToolResultEvent) => void;
  readonly onApiCall?: (event: ApiCallEvent) => void;
  readonly onRound?: (event: RoundCompleteEvent) => void;
}

export class ClaudeClient {
  private readonly client: Anthropic;
  private readonly model: string;
  private readonly defaultMaxTokens: number;

  constructor(options: ClaudeClientOptions = {}) {
    this.client = createAnthropicClient({
      ...(options.provider ? { provider: options.provider } : {}),
      ...(options.apiKey ? { apiKey: options.apiKey } : {}),
    });
    this.model = options.model ?? DEFAULT_MODEL;
    this.defaultMaxTokens = options.maxTokens ?? 4096;
  }

  /**
   * Send a message and handle the full tool-calling loop.
   * Returns the final text response after all tool calls are resolved.
   */
  async complete(
    prompt: string,
    options: CompletionOptions = {},
  ): Promise<string> {
    const messages: Anthropic.Messages.MessageParam[] = [
      { role: "user", content: prompt },
    ];
    const rawTools = options.tools?.toClaudeFormat();
    // Mark the LAST tool with cache_control so the entire tool array
    // (which is stable across rounds within a single complete() call) is
    // covered by Anthropic's positional prompt caching.
    const tools = rawTools?.length
      ? withCachedLastTool(rawTools)
      : rawTools;
    // Same idea for the system prompt — convert from bare string to the
    // structured form so it can carry an ephemeral cache_control marker.
    // After 5 minutes of inactivity the cache evicts; within that window
    // a cache hit costs ~10% of normal input tokens.
    const systemBlocks: Anthropic.Messages.TextBlockParam[] = options.system
      ? [
          {
            type: "text",
            text: options.system,
            cache_control: { type: "ephemeral" },
          },
        ]
      : [];

    const maxRounds = options.maxRounds ?? MAX_TOOL_ROUNDS;

    for (let round = 0; round < maxRounds; round++) {
      // Apply context windowing to prevent unbounded context growth.
      // Keep the first user message (the original prompt) and the
      // most recent N message pairs. Each "pair" is an assistant
      // message followed by a user (tool_result) message.
      const windowSize = options.contextWindow;
      let windowedMessages = messages;
      if (windowSize !== undefined && messages.length > 1 + windowSize * 2) {
        const firstMessage = messages[0]!;
        const recentMessages = messages.slice(-(windowSize * 2));
        windowedMessages = [firstMessage, ...recentMessages];
      }

      const apiStart = Date.now();
      // Retry layer sits OUTSIDE withLlmCall so each individual SDK
      // attempt is recorded by the observability wrapper with its own
      // outcome (rate_limit / overloaded / ok), even when the round
      // ultimately succeeds on attempt 2 or 3.
      const response = await callWithRetry(
        () =>
          withLlmCall(
            { provider: "claude", model: this.model, op: "complete" },
            () =>
              this.client.messages.create({
                model: this.model,
                max_tokens: options.maxTokens ?? this.defaultMaxTokens,
                ...(systemBlocks.length ? { system: systemBlocks } : {}),
                messages: windowedMessages,
                tools: tools?.length ? tools : undefined,
                temperature: options.temperature,
              }),
          ),
        {
          label: `claude:${this.model}:complete:round-${round}`,
          timeoutMs: CLAUDE_TIMEOUT_MS,
          maxAttempts: CLAUDE_MAX_ATTEMPTS,
          backoffMs: CLAUDE_BACKOFF_MS,
          logger: retryLogger,
        },
      );
      const roundDurationMs = Date.now() - apiStart;
      options.onApiCall?.({
        round,
        durationMs: roundDurationMs,
        inputTokens: response.usage.input_tokens,
        outputTokens: response.usage.output_tokens,
      });
      options.onRound?.({
        round,
        messages: windowedMessages,
        response: {
          content: response.content,
          stopReason: response.stop_reason,
          inputTokens: response.usage.input_tokens,
          outputTokens: response.usage.output_tokens,
        },
        durationMs: roundDurationMs,
      });

      // Extract text and tool_use blocks
      const textBlocks = response.content.filter(
        (b): b is Anthropic.Messages.TextBlock => b.type === "text",
      );
      const toolUseBlocks = response.content.filter(
        (b): b is Anthropic.Messages.ToolUseBlock => b.type === "tool_use",
      );

      // No tool calls — return text
      if (toolUseBlocks.length === 0 || response.stop_reason !== "tool_use") {
        return textBlocks.map((b) => b.text).join("\n");
      }

      // Execute tool calls and build tool_result messages
      const toolResults: Anthropic.Messages.ToolResultBlockParam[] = [];
      for (const toolUse of toolUseBlocks) {
        options.onToolCall?.({
          round,
          toolName: toolUse.name,
          input: toolUse.input,
        });
        const toolStart = Date.now();
        try {
          const result = await options.tools!.execute(
            toolUse.name,
            toolUse.input,
          );
          options.onToolResult?.({
            round,
            toolName: toolUse.name,
            durationMs: Date.now() - toolStart,
            isError: false,
          });
          toolResults.push({
            type: "tool_result",
            tool_use_id: toolUse.id,
            content: JSON.stringify(result),
          });
        } catch (err) {
          options.onToolResult?.({
            round,
            toolName: toolUse.name,
            durationMs: Date.now() - toolStart,
            isError: true,
          });
          toolResults.push({
            type: "tool_result",
            tool_use_id: toolUse.id,
            content: `Error: ${err instanceof Error ? err.message : String(err)}`,
            is_error: true,
          });
        }
      }

      // Append assistant response + tool results for next round
      messages.push({ role: "assistant", content: response.content });
      messages.push({ role: "user", content: toolResults });
    }

    throw new AiError("Max tool-calling rounds exceeded");
  }

  /**
   * Send a message and parse the response as structured data using Zod.
   * Retries once if parsing fails.
   */
  async completeStructured<T>(
    prompt: string,
    schema: z.ZodType<T>,
    options: CompletionOptions = {},
  ): Promise<T> {
    const structuredPrompt = `${prompt}\n\nRespond ONLY with valid JSON matching the required schema. No markdown, no code blocks, no explanation.`;

    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await this.complete(structuredPrompt, options);

      // Try to extract JSON from the response
      const jsonStr = extractJson(response);
      if (!jsonStr) {
        if (attempt === 0) continue;
        throw new AiError(`No valid JSON found in response: ${response.slice(0, 200)}`);
      }

      try {
        const parsed = JSON.parse(jsonStr);
        const result = schema.safeParse(parsed);
        if (result.success) return result.data;

        if (attempt === 0) continue;
        throw new AiError(`Response doesn't match schema: ${result.error.message}`);
      } catch (err) {
        if (attempt === 0) continue;
        throw new AiError(
          `Failed to parse structured response: ${err instanceof Error ? err.message : String(err)}`,
          err,
        );
      }
    }

    throw new AiError("Unreachable");
  }
}

/**
 * Tag the last tool in the array with a cache_control marker. Anthropic
 * caches positionally — marking the final tool caches everything before
 * and including it. Returns a new array; the input is unchanged.
 */
function withCachedLastTool(
  tools: readonly Anthropic.Messages.ToolUnion[],
): Anthropic.Messages.ToolUnion[] {
  if (tools.length === 0) return [...tools];
  const out = tools.slice();
  const last = out[out.length - 1]!;
  out[out.length - 1] = {
    ...last,
    cache_control: { type: "ephemeral" },
  } as Anthropic.Messages.ToolUnion;
  return out;
}

export function extractJson(text: string): string | null {
  const trimmed = text.trim();

  // Try to extract from markdown code block first
  const codeBlockMatch = /```(?:json)?\s*\n?([\s\S]*?)\n?```/.exec(trimmed);
  if (codeBlockMatch?.[1]) {
    return codeBlockMatch[1].trim();
  }

  // Find the first { or [ and match to its balanced closing counterpart.
  // This handles cases where the model appends text after the JSON.
  const startIdx = trimmed.search(/[{[]/);
  if (startIdx === -1) return null;

  const startChar = trimmed[startIdx]!;
  const endChar = startChar === "{" ? "}" : "]";
  let depth = 0;
  let inString = false;
  let escape = false;

  for (let i = startIdx; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (escape) { escape = false; continue; }
    if (ch === "\\") { escape = true; continue; }
    if (ch === '"') { inString = !inString; continue; }
    if (inString) continue;
    if (ch === startChar) depth++;
    else if (ch === endChar) {
      depth--;
      if (depth === 0) return trimmed.slice(startIdx, i + 1);
    }
  }

  // Fallback: greedy regex match (for malformed JSON)
  const jsonMatch = /(\{[\s\S]*\}|\[[\s\S]*\])/.exec(trimmed);
  return jsonMatch?.[1] ?? null;
}
