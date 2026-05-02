/**
 * Instrumentation wrapper for outbound LLM calls.
 *
 * Wraps a single Claude/Gemini API call so we get uniform observability:
 *   - structured info log on success (latency, token counts when available)
 *   - structured error log with classified outcome (rate_limit / overload /
 *     timeout / auth / unknown) — feeds Datadog availability dashboards
 *   - metrics: testa_agent.llm.duration_ms (distribution),
 *              testa_agent.llm.calls (count, tagged by outcome)
 *
 * Token counts and finish reason are extracted best-effort from common
 * SDK response shapes; missing fields just don't get logged.
 */

import { createLogger } from "../logger.js";
import { metrics } from "./datadog-metrics.js";

const log = createLogger("llm");

export type LlmProvider = "claude" | "gemini";

export type LlmOutcome =
  | "ok"
  | "rate_limit"
  | "overloaded"
  | "timeout"
  | "auth"
  | "invalid_response"
  | "error";

export interface LlmCallContext {
  readonly provider: LlmProvider;
  readonly model: string;
  /** Logical operation name — e.g. `analysis`, `roadmap`, `repair`. */
  readonly op: string;
  /** Optional correlation IDs added to logs/metrics. */
  readonly auditId?: string;
  readonly runId?: string;
}

interface MaybeUsage {
  readonly usage?: {
    readonly input_tokens?: number;
    readonly output_tokens?: number;
    readonly inputTokens?: number;
    readonly outputTokens?: number;
    readonly promptTokenCount?: number;
    readonly candidatesTokenCount?: number;
  };
  readonly stop_reason?: string;
  readonly stopReason?: string;
  readonly finishReason?: string;
}

export async function withLlmCall<T>(
  ctx: LlmCallContext,
  fn: () => Promise<T>,
): Promise<T> {
  const start = Date.now();
  try {
    const result = await fn();
    const durationMs = Date.now() - start;
    const usage = extractUsage(result);
    const finishReason = extractFinishReason(result);

    log.info(
      {
        event: "LLM_CALL_COMPLETED",
        provider: ctx.provider,
        model: ctx.model,
        op: ctx.op,
        outcome: "ok" satisfies LlmOutcome,
        durationMs,
        ...(usage.inputTokens !== undefined ? { inputTokens: usage.inputTokens } : {}),
        ...(usage.outputTokens !== undefined ? { outputTokens: usage.outputTokens } : {}),
        ...(finishReason ? { finishReason } : {}),
        ...(ctx.auditId ? { auditId: ctx.auditId } : {}),
        ...(ctx.runId ? { runId: ctx.runId } : {}),
      },
      `LLM_CALL_COMPLETED provider=${ctx.provider} op=${ctx.op} durationMs=${durationMs}`,
    );

    metrics.distribution("llm.duration_ms", durationMs, {
      provider: ctx.provider,
      model: ctx.model,
      op: ctx.op,
      outcome: "ok",
    });
    metrics.count("llm.calls", 1, {
      provider: ctx.provider,
      model: ctx.model,
      op: ctx.op,
      outcome: "ok",
    });

    return result;
  } catch (err) {
    const durationMs = Date.now() - start;
    const outcome = classifyError(err);
    const message = err instanceof Error ? err.message : String(err);
    const status = (err as { status?: number }).status;

    log.error(
      {
        event: "LLM_CALL_FAILED",
        provider: ctx.provider,
        model: ctx.model,
        op: ctx.op,
        outcome,
        durationMs,
        ...(status !== undefined ? { status } : {}),
        err: message,
        ...(ctx.auditId ? { auditId: ctx.auditId } : {}),
        ...(ctx.runId ? { runId: ctx.runId } : {}),
      },
      `LLM_CALL_FAILED provider=${ctx.provider} op=${ctx.op} outcome=${outcome} durationMs=${durationMs}`,
    );

    metrics.distribution("llm.duration_ms", durationMs, {
      provider: ctx.provider,
      model: ctx.model,
      op: ctx.op,
      outcome,
    });
    metrics.count("llm.calls", 1, {
      provider: ctx.provider,
      model: ctx.model,
      op: ctx.op,
      outcome,
    });

    throw err;
  }
}

function extractUsage(
  response: unknown,
): { inputTokens?: number; outputTokens?: number } {
  if (!response || typeof response !== "object") return {};
  const r = response as MaybeUsage;
  const usage = r.usage;
  if (!usage) return {};
  return {
    inputTokens:
      usage.input_tokens ?? usage.inputTokens ?? usage.promptTokenCount,
    outputTokens:
      usage.output_tokens ?? usage.outputTokens ?? usage.candidatesTokenCount,
  };
}

function extractFinishReason(response: unknown): string | undefined {
  if (!response || typeof response !== "object") return undefined;
  const r = response as MaybeUsage;
  return r.stop_reason ?? r.stopReason ?? r.finishReason;
}

function classifyError(err: unknown): LlmOutcome {
  if (!err) return "error";
  const message = (err instanceof Error ? err.message : String(err)).toLowerCase();
  const status = (err as { status?: number }).status;

  if (status === 429 || message.includes("429") || message.includes("rate limit") || message.includes("too many requests")) {
    return "rate_limit";
  }
  if (status === 503 || message.includes("503") || message.includes("overloaded") || message.includes("unavailable") || message.includes("high demand")) {
    return "overloaded";
  }
  if (status === 401 || status === 403 || message.includes("unauthorized") || message.includes("forbidden") || message.includes("api key")) {
    return "auth";
  }
  if (message.includes("timeout") || message.includes("deadline_exceeded") || message.includes("etimedout") || message.includes("fetch failed")) {
    return "timeout";
  }
  if (message.includes("invalid json") || message.includes("invalid response") || message.includes("schema")) {
    return "invalid_response";
  }
  return "error";
}
