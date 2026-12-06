/** Replay refuses unfaithful Mastra captures and keeps `rawPrompt` on replay rows. */

import { describe, expect, it, vi } from 'vitest';
import { replayCall } from '../../src/cro/console/replay.js';
import { setLlmCallRecorder } from '../../src/observability/llm-instrument.js';
import type { LlmCallRecord } from '../../src/observability/llm-instrument.js';

function makeDb(input: Record<string, unknown>) {
  const row = {
    id: 'call-1',
    audit_id: 'aud-1',
    job_id: null,
    task_name: null,
    provider: 'claude',
    model: 'claude-sonnet-4-5',
    op: 'mastra.observation',
    prompt_name: null,
    input: JSON.stringify(input),
    output: '{}',
    outcome: 'ok',
    error: null,
    duration_ms: 1,
    input_tokens: null,
    output_tokens: null,
    started_at: '2026-12-06T00:00:00Z',
  };
  return {
    query: vi.fn(async (sql: string) => ({
      rows: /FROM llm_call_log WHERE id/.test(sql) ? [row] : [],
    })),
  } as unknown as Parameters<typeof replayCall>[0];
}

function anthropic() {
  return {
    messages: {
      create: vi.fn(async () => ({
        content: [{ type: 'text', text: 'r' }],
        usage: { input_tokens: 1, output_tokens: 1 },
        stop_reason: 'end_turn',
      })),
    },
  } as never;
}

const BASE = { system: 's', prompt: 'p', imageCount: 0, rawPrompt: true };

describe('replayCall with Mastra captures', () => {
  it('refuses rows marked replayable:false with the stored reason', async () => {
    const client = anthropic();
    await expect(
      replayCall(
        makeDb({ ...BASE, replayable: false, replayReason: 'prompt has 2 user turns' }),
        client,
        'call-1',
      ),
    ).rejects.toThrow(/cannot replay.*2 user turns/i);
    expect((client as { messages: { create: unknown } }).messages.create).not.toHaveBeenCalled();
  });

  it('replays rows without the marker (legacy) and keeps rawPrompt on the replay row', async () => {
    const records: LlmCallRecord[] = [];
    setLlmCallRecorder((r) => {
      records.push(r);
    });
    try {
      const client = anthropic();
      await replayCall(makeDb(BASE), client, 'call-1');
      const sent = (client as { messages: { create: { mock: { calls: unknown[][] } } } }).messages
        .create.mock.calls[0]?.[0] as { messages: { content: string }[] };
      expect(sent.messages[0]?.content).toBe('p'); // no JSON-only suffix
      const stored = records[0]?.ctx.input as { rawPrompt?: boolean };
      expect(stored.rawPrompt).toBe(true);
    } finally {
      setLlmCallRecorder(null);
    }
  });

  it('replaying a replay row does not add the JSON-only suffix', async () => {
    const records: LlmCallRecord[] = [];
    setLlmCallRecorder((r) => {
      records.push(r);
    });
    try {
      await replayCall(makeDb(BASE), anthropic(), 'call-1');
      const storedInput = records[0]?.ctx.input;
      const client = anthropic();
      await replayCall(makeDb(storedInput as Record<string, unknown>), client, 'call-1');
      const sent = (client as { messages: { create: { mock: { calls: unknown[][] } } } }).messages
        .create.mock.calls[0]?.[0] as { messages: { content: string }[] };
      expect(sent.messages[0]?.content).toBe('p');
    } finally {
      setLlmCallRecorder(null);
    }
  });
});
