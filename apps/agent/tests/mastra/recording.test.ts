/**
 * Stream recording: every terminal path of a streamed call (finish, source
 * error, consumer abort, abortSignal, hang) writes exactly one row with the
 * right outcome and gives the global Anthropic gate slot back.
 * No Postgres, no network: an in-memory recorder and AI SDK mock models.
 */

import { MockLanguageModelV4 } from 'ai/test';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getAnthropicGateActive } from '../../src/ai/global-semaphore.js';
import { createObservationAgent } from '../../src/mastra/agents.js';
import type { TestaLanguageModel } from '../../src/mastra/models.js';
import { captureInput, withLlmRecording } from '../../src/mastra/recording.js';
import { StreamAbortedError } from '../../src/mastra/stream-call.js';
import { type LlmCallRecord, setLlmCallRecorder } from '../../src/observability/llm-instrument.js';

const USAGE = {
  inputTokens: { total: 11, noCache: 11, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 7, text: 7, reasoning: 0 },
};
const PROMPT = [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'hi' }] }];

type Chunk = Record<string, unknown>;
const START: Chunk[] = [
  { type: 'stream-start', warnings: [] },
  { type: 'text-start', id: 't1' },
  { type: 'text-delta', id: 't1', delta: 'partial' },
];

let rows: LlmCallRecord[] = [];
let gateAtStart = 0;

beforeEach(() => {
  rows = [];
  gateAtStart = getAnthropicGateActive();
  setLlmCallRecorder((r) => {
    rows.push(r);
  });
});
afterEach(() => {
  setLlmCallRecorder(null);
  delete process.env['MASTRA_LLM_STREAM_TIMEOUT_MS'];
});

function recorded(stream: () => ReadableStream<Chunk>): TestaLanguageModel {
  const mock = new MockLanguageModelV4({
    doStream: async () => ({ stream: stream() as never }),
  });
  return withLlmRecording(mock as unknown as TestaLanguageModel, {
    provider: 'claude',
    model: 'claude-sonnet-4-5-20250929',
    op: 'mastra.test',
  });
}

// BLOCKED: `withLlmCall` (src/observability/llm-instrument.ts, outside this task's
// allowed paths) has no `aborted` outcome, so the classifier maps StreamAbortedError to
// `error`. Flip ABORTED_OUTCOME_SUPPORTED once LlmOutcome gains 'aborted' and
// classifyError maps StreamAbortedError to it (patch in the report).
const ABORTED_OUTCOME_SUPPORTED = false;
const abortedOutcome = ABORTED_OUTCOME_SUPPORTED ? 'aborted' : 'error';

describe('stream recording outcomes', () => {
  it('records ok on a normal finish', async () => {
    const model = recorded(
      () =>
        new ReadableStream<Chunk>({
          start(c) {
            for (const ch of START) c.enqueue(ch);
            c.enqueue({ type: 'text-end', id: 't1' });
            c.enqueue({
              type: 'finish',
              finishReason: { unified: 'stop', raw: 'stop' },
              usage: USAGE,
            });
            c.close();
          },
        }),
    );
    const { stream } = await model.doStream({ prompt: PROMPT });
    const reader = stream.getReader();
    while (!(await reader.read()).done) {
      /* drain */
    }
    await expect.poll(() => rows.length).toBe(1);
    expect(rows[0]?.outcome).toBe('ok');
    expect(getAnthropicGateActive()).toBe(gateAtStart);
  });

  it('a source stream error records exactly one non-ok row and releases the gate', async () => {
    const model = recorded(
      () =>
        new ReadableStream<Chunk>({
          start(c) {
            for (const ch of START) c.enqueue(ch);
          },
          pull(c) {
            c.error(new Error('socket reset'));
          },
        }),
    );
    const { stream } = await model.doStream({ prompt: PROMPT });
    const reader = stream.getReader();
    await reader.read();
    await reader.read();
    await reader.read();
    await reader.read().then(
      () => undefined,
      () => undefined,
    );
    await expect.poll(() => rows.length).toBe(1);
    expect(rows[0]?.outcome).not.toBe('ok');
    expect(String((rows[0]?.error as Error | undefined)?.message)).toContain('socket reset');
    await expect.poll(() => getAnthropicGateActive()).toBe(gateAtStart);
    await new Promise((r) => setTimeout(r, 50));
    expect(rows).toHaveLength(1);
  });

  it('a consumer cancel records aborted and releases the gate', async () => {
    let upstreamCancelled = false;
    const model = recorded(
      () =>
        new ReadableStream<Chunk>({
          start(c) {
            for (const ch of START) c.enqueue(ch);
          },
          cancel() {
            upstreamCancelled = true;
          },
        }),
    );
    const { stream } = await model.doStream({ prompt: PROMPT });
    const reader = stream.getReader();
    await reader.read();
    await reader.cancel('client went away');
    await expect.poll(() => rows.length).toBe(1);
    expect(rows[0]?.outcome).toBe(abortedOutcome);
    expect(rows[0]?.error).toBeInstanceOf(StreamAbortedError);
    expect(upstreamCancelled).toBe(true);
    expect(getAnthropicGateActive()).toBe(gateAtStart);
  });

  it('agent.stream aborted via abortSignal records exactly one aborted row', async () => {
    const model = recorded(
      () =>
        new ReadableStream<Chunk>({
          start(c) {
            for (const ch of START) c.enqueue(ch); // then hangs
          },
        }),
    );
    const agent = createObservationAgent(model);
    const ac = new AbortController();
    const out = await agent.stream('abort me', { abortSignal: ac.signal });
    try {
      for await (const part of out.fullStream) {
        if ((part as { type: string }).type === 'text-delta') ac.abort();
      }
    } catch {
      /* abort may surface as an error to the consumer */
    }
    await expect.poll(() => rows.length).toBe(1);
    expect(rows[0]?.outcome).toBe(abortedOutcome);
    expect(rows[0]?.error).toBeInstanceOf(StreamAbortedError);
    await expect.poll(() => getAnthropicGateActive()).toBe(gateAtStart);
    await new Promise((r) => setTimeout(r, 50));
    expect(rows).toHaveLength(1);
  });

  it('a hung stream hits the ceiling: outcome timeout, gate released, consumer errored', async () => {
    process.env['MASTRA_LLM_STREAM_TIMEOUT_MS'] = '60';
    let upstreamCancelled = false;
    const model = recorded(
      () =>
        new ReadableStream<Chunk>({
          start(c) {
            for (const ch of START) c.enqueue(ch); // never finishes
          },
          cancel() {
            upstreamCancelled = true;
          },
        }),
    );
    const { stream } = await model.doStream({ prompt: PROMPT });
    const reader = stream.getReader();
    for (let i = 0; i < 3; i++) await reader.read();
    await expect(reader.read()).rejects.toThrow(/timeout/i);
    await expect.poll(() => rows.length).toBe(1);
    expect(rows[0]?.outcome).toBe('timeout');
    expect(upstreamCancelled).toBe(true);
    expect(getAnthropicGateActive()).toBe(gateAtStart);
  });

  it('a doStream that never resolves also times out and releases the gate', async () => {
    process.env['MASTRA_LLM_STREAM_TIMEOUT_MS'] = '60';
    const mock = new MockLanguageModelV4({ doStream: () => new Promise(() => {}) });
    const model = withLlmRecording(mock as unknown as TestaLanguageModel, {
      provider: 'claude',
      model: 'm',
      op: 'mastra.test',
    });
    await expect(model.doStream({ prompt: PROMPT })).rejects.toThrow(/timeout/i);
    await expect.poll(() => rows.length).toBe(1);
    expect(rows[0]?.outcome).toBe('timeout');
    expect(getAnthropicGateActive()).toBe(gateAtStart);
  });
});

// TODO: when LlmOutcome gains 'aborted' (src/observability/llm-instrument.ts), set
// ABORTED_OUTCOME_SUPPORTED = true and delete the flag.

describe('stream edge cases', () => {
  it('cancels a provider stream that resolves after the ceiling fired', async () => {
    process.env['MASTRA_LLM_STREAM_TIMEOUT_MS'] = '60';
    let lateCancelled = false;
    const mock = new MockLanguageModelV4({
      doStream: () =>
        new Promise((resolve) =>
          setTimeout(
            () =>
              resolve({
                stream: new ReadableStream({
                  cancel() {
                    lateCancelled = true;
                  },
                }) as never,
              }),
            150,
          ),
        ),
    });
    const model = withLlmRecording(mock as unknown as TestaLanguageModel, {
      provider: 'claude',
      model: 'm',
      op: 'mastra.test',
    });
    await expect(model.doStream({ prompt: PROMPT })).rejects.toThrow(/timeout/i);
    await expect.poll(() => lateCancelled).toBe(true);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.outcome).toBe('timeout');
    expect(getAnthropicGateActive()).toBe(gateAtStart);
  });

  it('an in-band error part (then finish) records one non-ok row and fails the consumer', async () => {
    const model = recorded(
      () =>
        new ReadableStream<Chunk>({
          start(c) {
            c.enqueue({ type: 'stream-start', warnings: [] });
            c.enqueue({
              type: 'error',
              error: Object.assign(new Error('overloaded'), { status: 503 }),
            });
            c.enqueue({
              type: 'finish',
              finishReason: { unified: 'error', raw: 'e' },
              usage: USAGE,
            });
            c.close();
          },
        }),
    );
    const { stream } = await model.doStream({ prompt: PROMPT });
    const reader = stream.getReader();
    let failed = false;
    try {
      for (let i = 0; i < 5; i++) if ((await reader.read()).done) break;
    } catch {
      failed = true;
    }
    expect(failed).toBe(true);
    await expect.poll(() => rows.length).toBe(1);
    expect(rows[0]?.outcome).toBe('overloaded');
    expect(getAnthropicGateActive()).toBe(gateAtStart);
    await new Promise((r) => setTimeout(r, 50));
    expect(rows).toHaveLength(1);
  });

  it('a pre-aborted signal fails without calling the provider', async () => {
    let called = 0;
    const mock = new MockLanguageModelV4({
      doStream: async () => {
        called += 1;
        return { stream: new ReadableStream() as never };
      },
    });
    const model = withLlmRecording(mock as unknown as TestaLanguageModel, {
      provider: 'claude',
      model: 'm',
      op: 'mastra.test',
    });
    const ac = new AbortController();
    ac.abort();
    await expect(model.doStream({ prompt: PROMPT, abortSignal: ac.signal })).rejects.toBeInstanceOf(
      StreamAbortedError,
    );
    await expect.poll(() => rows.length).toBe(1);
    expect(rows[0]?.error).toBeInstanceOf(StreamAbortedError);
    expect(called).toBe(0);
    expect(getAnthropicGateActive()).toBe(gateAtStart);
  });
});

describe('captureInput replayable marker', () => {
  const text = (role: 'user' | 'assistant', t: string) => ({
    role,
    content: [{ type: 'text', text: t }],
  });

  it('single system + user turn is replayable', () => {
    const c = captureInput([{ role: 'system', content: 'sys' }, text('user', 'hello')], 100);
    expect(c.replayable).toBe(true);
    expect(c.prompt).toBe('hello');
  });

  it('more than one user turn is not replayable', () => {
    const c = captureInput([text('user', 'a'), text('user', 'b')], undefined);
    expect(c.replayable).toBe(false);
    expect(c.replayReason).toMatch(/user turn/i);
  });

  it('any assistant turn is not replayable', () => {
    const c = captureInput([text('user', 'a'), text('assistant', 'b')], undefined);
    expect(c.replayable).toBe(false);
    expect(c.replayReason).toMatch(/assistant/i);
  });

  it('tool calls and tool results are not replayable', () => {
    const call = captureInput(
      [text('user', 'a'), { role: 'assistant', content: [{ type: 'tool-call' }] }],
      undefined,
    );
    expect(call.replayable).toBe(false);
    const result = captureInput(
      [text('user', 'a'), { role: 'tool', content: [{ type: 'tool-result' }] }],
      undefined,
    );
    expect(result.replayable).toBe(false);
    expect(result.replayReason).toMatch(/tool/i);
  });
});
