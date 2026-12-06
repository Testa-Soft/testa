import { simulateReadableStream } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';

export const PG_URL = process.env['MASTRA_TRIAL_PG_URL'];

/** The PG suites delete rows and drop a schema, so they only run against a local database. */
export function assertLocalPgUrl(url: string | undefined): void {
  let host = '';
  try {
    host = new URL(url ?? '').hostname;
  } catch {
    throw new Error('MASTRA_TRIAL_PG_URL is not a valid postgres URL');
  }
  if (host !== 'localhost' && host !== '127.0.0.1') {
    throw new Error(
      `MASTRA_TRIAL_PG_URL host must be localhost or 127.0.0.1 (got ${host}); refusing to run destructive tests`,
    );
  }
}

const USAGE = {
  inputTokens: { total: 11, noCache: 11, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 7, text: 7, reasoning: 0 },
};
const FINISH = { unified: 'stop' as const, raw: 'stop' };

export interface MockModelHandle {
  readonly model: MockLanguageModelV4;
  /** Every prompt the model actually received (generate + stream). */
  readonly prompts: unknown[];
}

/** AI SDK mock model that works for both doGenerate and doStream. */
export function makeMockModel(replyText = '{"ok":true}'): MockModelHandle {
  const prompts: unknown[] = [];
  const model = new MockLanguageModelV4({
    doGenerate: async (opts) => {
      prompts.push(opts.prompt);
      return {
        content: [{ type: 'text', text: replyText }],
        finishReason: FINISH,
        usage: USAGE,
        warnings: [],
      };
    },
    doStream: async (opts) => {
      prompts.push(opts.prompt);
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: 'stream-start', warnings: [] },
            { type: 'text-start', id: 't1' },
            { type: 'text-delta', id: 't1', delta: replyText },
            { type: 'text-end', id: 't1' },
            { type: 'finish', finishReason: FINISH, usage: USAGE },
          ],
        }),
      };
    },
  });
  return { model, prompts };
}

/** The system message text the mock model received on its last call. */
export function lastSystemText(prompts: unknown[]): string {
  const last = prompts[prompts.length - 1] as { role: string; content: unknown }[];
  return last
    .filter((m) => m.role === 'system')
    .map((m) => String(m.content))
    .join('\n');
}
