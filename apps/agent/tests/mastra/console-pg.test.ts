/**
 * Conditions 1 and 3 against a real Postgres (set MASTRA_TRIAL_PG_URL, e.g.
 * postgres://postgres:pg@localhost:55432/postgres?sslmode=disable). Skipped in CI
 * without a database. No LLM calls: the model is an AI SDK mock.
 *
 * 1. A console PUT (DB override) changes what the SAME Mastra Agent instance
 *    sends to the model, with no restart.
 * 3. Mastra model calls land in llm_call_log (numeric tokens, prompt_name,
 *    auditId) and a text-only call replays through the console route.
 */

import type Anthropic from '@anthropic-ai/sdk';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { installLlmCallRecorder } from '../../src/cro/console/llm-recorder.js';
import { getCanonicalPrompt, refreshPromptCache } from '../../src/cro/console/prompt-registry.js';
import { createConsoleRoutes } from '../../src/cro/console/routes.js';
import { type Db, createCroDatabase, llmCallLogRepo } from '../../src/cro/shared/db.js';
import { OBSERVATION_PROMPT_NAME, createObservationAgent } from '../../src/mastra/agents.js';
import type { TestaLanguageModel } from '../../src/mastra/models.js';
import { withLlmRecording } from '../../src/mastra/recording.js';
import { getAnthropicGateActive } from '../../src/ai/global-semaphore.js';
import { runWithLlmContext } from '../../src/observability/llm-context.js';
import { setLlmCallRecorder } from '../../src/observability/llm-instrument.js';
import { PG_URL, assertLocalPgUrl, lastSystemText, makeMockModel } from './helpers.js';

describe.skipIf(!PG_URL)('console override + llm_call_log (conditions 1 and 3, real PG)', () => {
  let db: Db;
  const fakeAnthropic = {
    messages: {
      create: vi.fn(async () => ({
        content: [{ type: 'text', text: 'replayed' }],
        usage: { input_tokens: 5, output_tokens: 4 },
        stop_reason: 'end_turn',
      })),
    },
  } as unknown as Anthropic;

  beforeAll(async () => {
    assertLocalPgUrl(PG_URL);
    process.env['DATABASE_URL'] = PG_URL;
    db = createCroDatabase();
    await llmCallLogRepo.listByAuditId(db, 'b1-init'); // barrier: waits for CRO migrations
    await db.query("DELETE FROM llm_call_log WHERE audit_id LIKE 'b1-%'");
    await db.query('DELETE FROM prompt_overrides WHERE name = $1', [OBSERVATION_PROMPT_NAME]);
    await refreshPromptCache(db);
    installLlmCallRecorder(db);
  });

  afterAll(async () => {
    await db.query('DELETE FROM prompt_overrides WHERE name = $1', [OBSERVATION_PROMPT_NAME]);
    await refreshPromptCache(db);
    setLlmCallRecorder(null);
    await db.end();
  });

  function recorded(model: ReturnType<typeof makeMockModel>['model']): TestaLanguageModel {
    return withLlmRecording(model as unknown as TestaLanguageModel, {
      provider: 'claude',
      model: 'claude-sonnet-4-5-20250929',
      op: 'mastra.observation',
      promptName: OBSERVATION_PROMPT_NAME,
    });
  }

  it('condition 1: console PUT changes the running agent instructions without restart', async () => {
    const { model, prompts } = makeMockModel();
    const agent = createObservationAgent(recorded(model));
    const app = createConsoleRoutes(db, 'http://localhost', fakeAnthropic);

    await agent.generate('hello');
    expect(lastSystemText(prompts)).toBe(getCanonicalPrompt(OBSERVATION_PROMPT_NAME));

    const res = await app.request(`/api/console/prompts/${OBSERVATION_PROMPT_NAME}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: 'You are the TUNED analyst v2.', updatedBy: 'b1-test' }),
    });
    expect(res.status).toBe(200);

    await agent.generate('hello again'); // same Agent instance, no re-construction
    expect(lastSystemText(prompts)).toBe('You are the TUNED analyst v2.');

    await app.request(`/api/console/prompts/${OBSERVATION_PROMPT_NAME}`, { method: 'DELETE' });
    await agent.generate('third');
    expect(lastSystemText(prompts)).toBe(getCanonicalPrompt(OBSERVATION_PROMPT_NAME));
  });

  it('condition 3: mastra calls land in llm_call_log and replay from the console', async () => {
    const { model } = makeMockModel('{"ok":true}');
    const agent = createObservationAgent(recorded(model));
    await runWithLlmContext({ auditId: 'b1-audit-1', taskName: 'trial' }, () =>
      agent.generate('Summarise: checkout is slow'),
    );

    const rows = await llmCallLogRepo.listByAuditId(db, 'b1-audit-1');
    expect(rows).toHaveLength(1);
    const row = rows[0];
    expect(row?.provider).toBe('claude');
    expect(row?.op).toBe('mastra.observation');
    expect(row?.prompt_name).toBe(OBSERVATION_PROMPT_NAME);
    expect(row?.outcome).toBe('ok');
    expect(row?.input_tokens).toBe(11);
    expect(row?.output_tokens).toBe(7);
    expect(row?.output).toContain('ok');
    const input = JSON.parse(row?.input ?? '{}') as { prompt: string; imageCount: number };
    expect(input.prompt).toContain('checkout is slow');
    expect(input.imageCount).toBe(0);

    // Replay through the console route (fake Anthropic client).
    const app = createConsoleRoutes(db, 'http://localhost', fakeAnthropic);
    const res = await app.request(`/api/console/calls/${row?.id}/replay`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { outputText: string; replayCallId: string };
    expect(body.outputText).toBe('replayed');
    const after = await llmCallLogRepo.listByAuditId(db, 'b1-audit-1');
    expect(after.map((r) => r.op)).toContain('replay.mastra.observation');
    // Faithful replay: the user text sent is exactly what the Mastra call sent.
    const sent = (
      fakeAnthropic.messages.create as unknown as { mock: { calls: unknown[][] } }
    ).mock.calls.at(-1)?.[0] as { messages: { content: string }[] };
    expect(sent.messages[0]?.content).toBe(input.prompt);
  });

  it('condition 3: streaming calls (agent.stream) are recorded at stream finish', async () => {
    const { model } = makeMockModel('streamed reply');
    const agent = createObservationAgent(recorded(model));
    await runWithLlmContext({ auditId: 'b1-audit-3' }, async () => {
      const out = await agent.stream('stream me');
      expect(await out.text).toBe('streamed reply');
    });
    const rows = await llmCallLogRepo.listByAuditId(db, 'b1-audit-3');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.input_tokens).toBe(11);
    expect(rows[0]?.output).toContain('streamed reply');
  });

  it('cancelled streams release the gate and still write a row', async () => {
    const { model } = makeMockModel('partial');
    const wrapped = recorded(model);
    const gateAtStart = getAnthropicGateActive();
    await runWithLlmContext({ auditId: 'b1-audit-4' }, async () => {
      const { stream } = await wrapped.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'abort me' }] }],
      });
      const reader = stream.getReader();
      await reader.read();
      await reader.cancel('client went away');
    });
    await vi.waitFor(async () => {
      expect(await llmCallLogRepo.listByAuditId(db, 'b1-audit-4')).toHaveLength(1);
    });
    const [row] = await llmCallLogRepo.listByAuditId(db, 'b1-audit-4');
    // Not `ok`: a consumer abort is a cancelled call. (`aborted` once llm-instrument knows it.)
    expect(row?.outcome).not.toBe('ok');
    expect(row?.error).toMatch(/cancel|abort/i);
    expect(getAnthropicGateActive()).toBe(gateAtStart);
  });

  it('records failures as rows too (outcome, error)', async () => {
    const { MockLanguageModelV4 } = await import('ai/test');
    const failing = new MockLanguageModelV4({
      doGenerate: async () => {
        throw Object.assign(new Error('429 rate limit'), { status: 429 });
      },
      doStream: async () => {
        throw Object.assign(new Error('429 rate limit'), { status: 429 });
      },
    });
    const agent = createObservationAgent(recorded(failing as never));
    await runWithLlmContext({ auditId: 'b1-audit-2' }, async () => {
      await agent.generate('x').catch(() => undefined);
    });
    const rows = await llmCallLogRepo.listByAuditId(db, 'b1-audit-2');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.outcome).toBe('rate_limit');
  });
});
