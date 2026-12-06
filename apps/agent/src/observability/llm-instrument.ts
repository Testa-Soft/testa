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

import { withAnthropicGate, withGeminiGate } from '../ai/global-semaphore.js';
import { createLogger } from '../logger.js';
import { metrics } from './datadog-metrics.js';
import { logEvent } from './event-log.js';
import { getAmbientLlmContext } from './llm-context.js';

const log = createLogger('llm');

export type LlmProvider = 'claude' | 'gemini';

export type LlmOutcome =
  | 'ok'
  | 'rate_limit'
  | 'overloaded'
  | 'timeout'
  | 'auth'
  | 'invalid_response'
  | 'error';

export interface LlmCallContext {
  readonly provider: LlmProvider;
  readonly model: string;
  /** Logical operation name — e.g. `analysis`, `roadmap`, `repair`. */
  readonly op: string;
  /** Optional correlation IDs added to logs/metrics. */
  readonly auditId?: string;
  readonly runId?: string;
  /**
   * Optional pipeline correlation. Filled in by the orchestrator so the
   * console can group LLM calls by stage (visual-analysis, synthesis…).
   */
  readonly jobId?: string;
  readonly taskName?: string;
  /**
   * Logical prompt id (e.g. "synthesis", "decision-tree.structure"). When set
   * the console can show which prompt produced the call and link to the
   * prompt-override editor.
   */
  readonly promptName?: string;
  /**
   * Best-effort serialization of the inbound payload (messages array,
   * generated user prompt + system, etc.). Anything serializable. The
   * recorder persists this verbatim so colleagues can replay/diff calls.
   */
  readonly input?: unknown;
}

/**
 * Record passed to the optional recorder. Captured for every call regardless
 * of outcome — the recorder decides what to persist.
 */
export interface LlmCallRecord {
  readonly ctx: LlmCallContext;
  readonly outcome: LlmOutcome;
  readonly durationMs: number;
  readonly output: unknown;
  readonly error?: unknown;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  /**
   * Anthropic prompt-cache metrics. `cacheCreate` is the input tokens
   * billed at the cache-write rate (1.25× normal); `cacheRead` is the
   * input tokens billed at the cache-hit rate (~10% of normal). Useful
   * for verifying that prompt caching is actually engaging on Sonnet
   * paths after the resilience PR.
   */
  readonly cacheCreateTokens?: number;
  readonly cacheReadTokens?: number;
}

export type LlmCallRecorder = (record: LlmCallRecord) => void | Promise<void>;

let activeRecorder: LlmCallRecorder | null = null;

/**
 * Install a recorder invoked after every withLlmCall (success or failure).
 * The cro module registers one at startup that persists I/O to llm_call_log
 * when auditId is present. Pass `null` to disable.
 */
export function setLlmCallRecorder(recorder: LlmCallRecorder | null): void {
  activeRecorder = recorder;
}

/**
 * Internal — invoked by withLlmCall. Recorder errors are swallowed to a
 * logged warning so observability never breaks the request path.
 */
async function fireRecorder(record: LlmCallRecord): Promise<void> {
  if (!activeRecorder) return;
  try {
    await activeRecorder(record);
  } catch (err) {
    log.warn(
      { err: err instanceof Error ? err.message : String(err) },
      'llm call recorder threw — observability data dropped',
    );
  }
}

interface MaybeUsage {
  readonly usage?: {
    readonly input_tokens?: number;
    readonly output_tokens?: number;
    readonly inputTokens?: number;
    readonly outputTokens?: number;
    readonly promptTokenCount?: number;
    readonly candidatesTokenCount?: number;
    readonly cache_creation_input_tokens?: number;
    readonly cache_read_input_tokens?: number;
  };
  readonly stop_reason?: string;
  readonly stopReason?: string;
  readonly finishReason?: string;
}

export async function withLlmCall<T>(rawCtx: LlmCallContext, fn: () => Promise<T>): Promise<T> {
  // Merge ambient context (set by the audit runner via AsyncLocalStorage)
  // into the explicit ctx. Explicit fields win — call sites that already
  // pass auditId keep their precedence.
  const ambient = getAmbientLlmContext();
  const ctx: LlmCallContext = ambient
    ? {
        ...rawCtx,
        auditId: rawCtx.auditId ?? ambient.auditId,
        jobId: rawCtx.jobId ?? ambient.jobId,
        taskName: rawCtx.taskName ?? ambient.taskName,
      }
    : rawCtx;
  // Route every call through its provider's global concurrency gate so
  // crawl-phase + classification + post-crawl batched analysis can't
  // collectively blow the rate limit even when each phase respects its own
  // per-phase cap. Anthropic and Gemini have independent quotas and thus
  // independent gates; the Gemini gate covers the CRO_PROVIDER=gemini path,
  // the cross-provider fallback, and the variation generator.
  const gated =
    ctx.provider === 'claude'
      ? withAnthropicGate(fn)
      : ctx.provider === 'gemini'
        ? withGeminiGate(fn)
        : fn();
  const start = Date.now();
  try {
    const result = await gated;
    const durationMs = Date.now() - start;
    const usage = extractUsage(result);
    const finishReason = extractFinishReason(result);

    logEvent(log, 'info', {
      event: 'LLM_CALL_COMPLETED',
      provider: ctx.provider,
      model: ctx.model,
      op: ctx.op,
      outcome: 'ok' satisfies LlmOutcome,
      durationMs,
      ...(usage.inputTokens !== undefined ? { inputTokens: usage.inputTokens } : {}),
      ...(usage.outputTokens !== undefined ? { outputTokens: usage.outputTokens } : {}),
      ...(usage.cacheCreateTokens !== undefined
        ? { cacheCreateTokens: usage.cacheCreateTokens }
        : {}),
      ...(usage.cacheReadTokens !== undefined ? { cacheReadTokens: usage.cacheReadTokens } : {}),
      ...(finishReason ? { finishReason } : {}),
      // Correlation ids (analysis_id / job_id / url / task_name) are injected
      // globally by the logger mixin from the ambient context. run_id is the
      // crawl-run id (screenshots dir), not in that set, so tag it here.
      ...(ctx.runId ? { run_id: ctx.runId } : {}),
    });

    metrics.distribution('llm.duration_ms', durationMs, {
      provider: ctx.provider,
      model: ctx.model,
      op: ctx.op,
      outcome: 'ok',
    });
    metrics.count('llm.calls', 1, {
      provider: ctx.provider,
      model: ctx.model,
      op: ctx.op,
      outcome: 'ok',
    });

    await fireRecorder({
      ctx,
      outcome: 'ok',
      durationMs,
      output: result,
      ...(usage.inputTokens !== undefined ? { inputTokens: usage.inputTokens } : {}),
      ...(usage.outputTokens !== undefined ? { outputTokens: usage.outputTokens } : {}),
      ...(usage.cacheCreateTokens !== undefined
        ? { cacheCreateTokens: usage.cacheCreateTokens }
        : {}),
      ...(usage.cacheReadTokens !== undefined ? { cacheReadTokens: usage.cacheReadTokens } : {}),
    });

    return result;
  } catch (err) {
    const durationMs = Date.now() - start;
    const outcome = classifyError(err);
    const message = err instanceof Error ? err.message : String(err);
    const status = (err as { status?: number }).status;

    logEvent(log, 'error', {
      event: 'LLM_CALL_FAILED',
      provider: ctx.provider,
      model: ctx.model,
      op: ctx.op,
      outcome,
      durationMs,
      ...(status !== undefined ? { status } : {}),
      err: message,
      ...(ctx.runId ? { run_id: ctx.runId } : {}),
    });

    metrics.distribution('llm.duration_ms', durationMs, {
      provider: ctx.provider,
      model: ctx.model,
      op: ctx.op,
      outcome,
    });
    metrics.count('llm.calls', 1, {
      provider: ctx.provider,
      model: ctx.model,
      op: ctx.op,
      outcome,
    });

    await fireRecorder({
      ctx,
      outcome,
      durationMs,
      output: null,
      error: err,
    });

    throw err;
  }
}

function extractUsage(response: unknown): {
  inputTokens?: number;
  outputTokens?: number;
  cacheCreateTokens?: number;
  cacheReadTokens?: number;
} {
  if (!response || typeof response !== 'object') return {};
  const r = response as MaybeUsage;
  const usage = r.usage;
  if (!usage) return {};
  return {
    inputTokens: usage.input_tokens ?? usage.inputTokens ?? usage.promptTokenCount,
    outputTokens: usage.output_tokens ?? usage.outputTokens ?? usage.candidatesTokenCount,
    ...(usage.cache_creation_input_tokens !== undefined
      ? { cacheCreateTokens: usage.cache_creation_input_tokens }
      : {}),
    ...(usage.cache_read_input_tokens !== undefined
      ? { cacheReadTokens: usage.cache_read_input_tokens }
      : {}),
  };
}

function extractFinishReason(response: unknown): string | undefined {
  if (!response || typeof response !== 'object') return undefined;
  const r = response as MaybeUsage;
  return r.stop_reason ?? r.stopReason ?? r.finishReason;
}

function classifyError(err: unknown): LlmOutcome {
  if (!err) return 'error';
  const message = (err instanceof Error ? err.message : String(err)).toLowerCase();
  const status = (err as { status?: number }).status;

  if (
    status === 429 ||
    message.includes('429') ||
    message.includes('rate limit') ||
    message.includes('too many requests')
  ) {
    return 'rate_limit';
  }
  if (
    status === 503 ||
    message.includes('503') ||
    message.includes('overloaded') ||
    message.includes('unavailable') ||
    message.includes('high demand')
  ) {
    return 'overloaded';
  }
  if (
    status === 401 ||
    status === 403 ||
    message.includes('unauthorized') ||
    message.includes('forbidden') ||
    message.includes('api key')
  ) {
    return 'auth';
  }
  if (
    message.includes('timeout') ||
    message.includes('deadline_exceeded') ||
    message.includes('etimedout') ||
    message.includes('fetch failed')
  ) {
    return 'timeout';
  }
  if (
    message.includes('invalid json') ||
    message.includes('invalid response') ||
    message.includes('schema')
  ) {
    return 'invalid_response';
  }
  return 'error';
}
