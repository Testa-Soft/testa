/**
 * Recording middleware: routes every AI SDK model call (generate AND stream,
 * Mastra agents use either) through the existing `withLlmCall` wrapper, so a
 * Mastra call gets the same global concurrency gate, metrics and `llm_call_log`
 * row (via the installed recorder) as `generateWithClaude`.
 *
 * The recorded `input` is shaped as the console replay's `CapturedInput`
 * (`system`, `prompt`, `maxTokens`, `imageCount`) plus `rawPrompt: true`, so
 * `replayCall` can re-run text-only calls against the current prompt registry.
 */

import { wrapLanguageModel } from 'ai';
import { type LlmProvider, withLlmCall } from '../observability/llm-instrument.js';
import type { TestaLanguageModel } from './models.js';

export interface RecordingOptions {
  readonly provider: LlmProvider;
  readonly model: string;
  readonly op: string;
  readonly promptName?: string;
}

interface PromptPart {
  readonly type: string;
  readonly text?: string;
  readonly mediaType?: string;
}
interface PromptMessage {
  readonly role: string;
  readonly content: string | readonly PromptPart[];
}

export interface CapturedCall {
  readonly system: string;
  readonly prompt: string;
  readonly maxTokens: number | null;
  readonly imageCount: number;
  readonly rawPrompt: true;
}

/** Flatten an AI SDK prompt into the replay-friendly shape. */
export function captureInput(
  prompt: readonly PromptMessage[],
  maxOutputTokens: number | undefined,
): CapturedCall {
  const system: string[] = [];
  const user: string[] = [];
  let imageCount = 0;
  for (const m of prompt) {
    if (m.role === 'system' && typeof m.content === 'string') {
      system.push(m.content);
      continue;
    }
    if (typeof m.content === 'string') {
      user.push(m.content);
      continue;
    }
    for (const part of m.content) {
      if (part.type === 'text' && part.text) user.push(part.text);
      else if (part.type === 'file' && part.mediaType?.startsWith('image/')) imageCount += 1;
    }
  }
  return {
    system: system.join('\n\n'),
    prompt: user.join('\n\n'),
    maxTokens: maxOutputTokens ?? null,
    imageCount,
    rawPrompt: true,
  };
}

interface SpecUsage {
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
function recordView(content: unknown, usage: SpecUsage | undefined, finishReason: unknown) {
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

export function withLlmRecording(
  model: TestaLanguageModel,
  opts: RecordingOptions,
): TestaLanguageModel {
  const ctx = (params: { prompt: unknown; maxOutputTokens?: number | undefined }) => ({
    provider: opts.provider,
    model: opts.model,
    op: opts.op,
    ...(opts.promptName ? { promptName: opts.promptName } : {}),
    input: captureInput(params.prompt as PromptMessage[], params.maxOutputTokens),
  });

  return wrapLanguageModel({
    model,
    middleware: {
      specificationVersion: 'v4',
      wrapGenerate: async ({ doGenerate, params }) => {
        let result: Awaited<ReturnType<typeof doGenerate>> | undefined;
        await withLlmCall(ctx(params), async () => {
          result = await doGenerate();
          return recordView(result.content, result.usage, result.finishReason);
        });
        if (!result) throw new Error('doGenerate returned no result');
        return result;
      },
      wrapStream: async ({ doStream, params }) => {
        // Hold the gate + record when the model emits `finish` (or the stream ends).
        type StreamResult = Awaited<ReturnType<typeof doStream>>;
        let resolveDone: () => void = () => {};
        let rejectDone: (e: unknown) => void = () => {};
        const done = new Promise<void>((res, rej) => {
          resolveDone = res;
          rejectDone = rej;
        });
        let finalView = recordView([], undefined, undefined);
        const started = new Promise<StreamResult>((resolveStart, rejectStart) => {
          void withLlmCall(ctx(params), async () => {
            try {
              resolveStart(await doStream());
            } catch (err) {
              rejectStart(err);
              throw err;
            }
            await done;
            return finalView;
          }).catch(() => {});
        });
        const result = await started;
        const text: string[] = [];
        // `cancel` is in Node 22 but missing from the ES2022 lib typings.
        const transformer: Transformer<unknown, unknown> & { cancel?: () => void } = {
          transform(chunk, controller) {
            const c = chunk as {
              type: string;
              delta?: string;
              usage?: SpecUsage;
              finishReason?: unknown;
              error?: unknown;
            };
            if (c.type === 'text-delta' && c.delta) text.push(c.delta);
            if (c.type === 'finish') {
              finalView = recordView(
                [{ type: 'text', text: text.join('') }],
                c.usage,
                c.finishReason,
              );
              resolveDone();
            }
            if (c.type === 'error') rejectDone(c.error);
            controller.enqueue(chunk);
          },
          flush() {
            resolveDone();
          },
          // Consumer abort: release the global gate slot and record what we have.
          cancel() {
            resolveDone();
          },
        };
        const transform = new TransformStream(transformer);
        return { ...result, stream: result.stream.pipeThrough(transform) as typeof result.stream };
      },
    },
  }) as TestaLanguageModel;
}
