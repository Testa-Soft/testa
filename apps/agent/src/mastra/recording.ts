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
import { recordView, wrapStreamCall } from './stream-call.js';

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
  /** False when the flattened `prompt` cannot faithfully re-run (multi-turn, tools). */
  readonly replayable: boolean;
  readonly replayReason?: string;
}

/** Why a prompt cannot be replayed as one user string, or undefined when it can. */
function replayBlocker(prompt: readonly PromptMessage[]): string | undefined {
  const userTurns = prompt.filter((m) => m.role === 'user').length;
  if (prompt.some((m) => m.role === 'assistant')) return 'prompt has an assistant turn';
  const parts = prompt.flatMap((m) => (typeof m.content === 'string' ? [] : [...m.content]));
  if (
    prompt.some((m) => m.role === 'tool') ||
    parts.some((p) => p.type === 'tool-call' || p.type === 'tool-result')
  ) {
    return 'prompt has tool calls or tool results';
  }
  if (userTurns > 1) return `prompt has ${userTurns} user turns (replay supports one)`;
  return undefined;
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
  const blocker = replayBlocker(prompt);
  return {
    system: system.join('\n\n'),
    prompt: user.join('\n\n'),
    maxTokens: maxOutputTokens ?? null,
    imageCount,
    rawPrompt: true,
    replayable: blocker === undefined,
    ...(blocker ? { replayReason: blocker } : {}),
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
      wrapStream: ({ doStream, params }) => wrapStreamCall(ctx(params), doStream, params),
    },
  }) as TestaLanguageModel;
}
