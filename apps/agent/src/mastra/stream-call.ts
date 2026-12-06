/**
 * Streamed model calls under `withLlmCall`.
 *
 * The global Anthropic gate slot and the `llm_call_log` row both belong to the
 * call, so the slot is held until the stream reaches ONE terminal state:
 *
 *   finish / end of stream  -> recorded `ok`
 *   source stream error     -> recorded as the error's classified outcome
 *   consumer cancel/abort   -> recorded `aborted` (and the source is cancelled)
 *   total time ceiling      -> recorded `timeout` (and the source is cancelled)
 *
 * The ceiling stops a hung provider connection from holding a gate slot
 * forever. Default 10 minutes (the old Anthropic SDK request timeout);
 * `MASTRA_LLM_STREAM_TIMEOUT_MS` overrides it.
 */

import { type LlmCallContext, withLlmCall } from '../observability/llm-instrument.js';

export const DEFAULT_STREAM_TIMEOUT_MS = 10 * 60 * 1000;
export const STREAM_TIMEOUT_ENV = 'MASTRA_LLM_STREAM_TIMEOUT_MS';

/** Recorded as `aborted` when the caller walks away from a call. */
export class StreamAbortedError extends Error {
  constructor(message = 'LLM stream aborted by the consumer') {
    super(message);
    this.name = 'StreamAbortedError';
  }
}

export function streamTimeoutMs(): number {
  const n = Number(process.env[STREAM_TIMEOUT_ENV]);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_STREAM_TIMEOUT_MS;
}

export interface SpecUsage {
  readonly inputTokens?: { readonly total?: number | undefined } | number;
  readonly outputTokens?: { readonly total?: number | undefined } | number;
}

function total(v: SpecUsage['inputTokens']): number | undefined {
  return typeof v === 'number' ? v : v?.total;
}

/**
 * `withLlmCall` reads `usage.input_tokens`; AI SDK v7 nests tokens as
 * `{ inputTokens: { total } }`. Hand it a flat view so DB columns get integers.
 */
export function recordView(content: unknown, usage: SpecUsage | undefined, finishReason: unknown) {
  const input = total(usage?.inputTokens);
  const output = total(usage?.outputTokens);
  return {
    content,
    finishReason,
    usage: {
      ...(input !== undefined ? { input_tokens: input } : {}),
      ...(output !== undefined ? { output_tokens: output } : {}),
    },
  };
}

interface StreamPart {
  readonly type: string;
  readonly delta?: string;
  readonly usage?: SpecUsage;
  readonly finishReason?: unknown;
  readonly error?: unknown;
}

interface StreamLike<T> {
  readonly stream: ReadableStream<T>;
}

export async function wrapStreamCall<R extends StreamLike<unknown>>(
  ctx: LlmCallContext,
  doStream: () => PromiseLike<R>,
  params: { readonly abortSignal?: AbortSignal | undefined },
): Promise<R> {
  const timeoutMs = streamTimeoutMs();
  let settle: (outcome: { ok: true } | { ok: false; error: unknown }) => void = () => {};
  const done = new Promise<{ ok: true } | { ok: false; error: unknown }>((res) => {
    settle = res;
  });
  let settled = false;
  let settledError: unknown;
  const finish = (outcome: { ok: true } | { ok: false; error: unknown }) => {
    if (settled) return;
    settled = true;
    if (!outcome.ok) settledError = outcome.error;
    settle(outcome);
  };

  let finalView = recordView([], undefined, undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutError = () => new Error(`LLM stream timeout after ${timeoutMs}ms`);

  const started = new Promise<R>((resolveStart, rejectStart) => {
    void withLlmCall(ctx, async () => {
      timer = setTimeout(() => finish({ ok: false, error: timeoutError() }), timeoutMs);
      const onAbort = () => finish({ ok: false, error: new StreamAbortedError() });
      try {
        params.abortSignal?.addEventListener('abort', onAbort, { once: true });
        // Also covers aborts that happened while this call waited in the gate queue.
        if (params.abortSignal?.aborted) throw new StreamAbortedError();
        // A hung `doStream()` must not hold the slot either: race it with the ceiling.
        const pending = Promise.resolve(doStream());
        const lost = done.then((o) => {
          throw o.ok ? new Error('stream finished before start') : o.error;
        });
        let result: R;
        try {
          result = await Promise.race([pending, lost]);
        } catch (err) {
          // The ceiling/abort won: a stream that resolves later has no consumer, so cancel it.
          void pending.then(
            (late) => late.stream.cancel().catch(() => {}),
            () => {},
          );
          throw err;
        }
        resolveStart(result);
        const outcome = await done;
        if (!outcome.ok) throw outcome.error;
        return finalView;
      } catch (err) {
        rejectStart(err);
        throw err;
      } finally {
        clearTimeout(timer);
        params.abortSignal?.removeEventListener('abort', onAbort);
      }
    }).catch(() => {});
  });

  const result = await started;
  if (settled) {
    // Settled (timeout/abort) in the same tick the stream arrived: nobody will read it.
    void result.stream.cancel().catch(() => {});
    throw settledError ?? new StreamAbortedError();
  }
  const reader = result.stream.getReader();
  const text: string[] = [];
  const observe = (chunk: unknown) => {
    const c = chunk as StreamPart;
    if (c.type === 'text-delta' && c.delta) text.push(c.delta);
    if (c.type === 'finish') {
      finalView = recordView([{ type: 'text', text: text.join('') }], c.usage, c.finishReason);
      finish({ ok: true });
    }
    if (c.type === 'error') finish({ ok: false, error: c.error });
  };

  const guarded = new ReadableStream<unknown>(
    {
      start(controller) {
        // Ceiling or abortSignal fired mid-stream: cancel the source, fail the consumer.
        void done.then((o) => {
          if (o.ok) return;
          void reader.cancel(o.error).catch(() => {});
          try {
            controller.error(o.error);
          } catch {
            /* consumer already cancelled */
          }
        });
      },
      async pull(controller) {
        try {
          const { done: end, value } = await reader.read();
          if (end) {
            finish({ ok: true });
            controller.close();
            return;
          }
          observe(value);
          controller.enqueue(value);
        } catch (err) {
          finish({ ok: false, error: err });
          controller.error(err);
        }
      },
      cancel(reason) {
        finish({
          ok: false,
          error: new StreamAbortedError(
            reason instanceof Error ? reason.message : 'LLM stream cancelled by the consumer',
          ),
        });
        return reader.cancel(reason);
      },
    },
    { highWaterMark: 0 },
  );
  return { ...result, stream: guarded as typeof result.stream };
}
