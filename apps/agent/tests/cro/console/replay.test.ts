/**
 * Verifies the replay helper rejects unreplayable calls (Gemini, image-bearing,
 * missing input) before hitting the Anthropic SDK and returns the expected
 * shape on success.
 */

import { describe, expect, it, vi, afterEach } from "vitest";
import { replayCall } from "../../../src/cro/console/replay.js";
import {
  _setOverrideForTest,
  listPromptDefinitions,
} from "../../../src/cro/console/prompt-registry.js";

function makeDb(rowOverride: Record<string, unknown> = {}) {
  const row = {
    id: "call-1",
    audit_id: "aud-1",
    job_id: null,
    task_name: "test-synthesizer",
    provider: "claude",
    model: "claude-sonnet-4-5",
    op: "cro.generate",
    prompt_name: "synthesis.system",
    input: JSON.stringify({
      system: "old voice",
      prompt: "Synthesize 5 ideas",
      schemaHint: "{ ... }",
      maxTokens: 4096,
      imageCount: 0,
    }),
    output: "{}",
    outcome: "ok",
    error: null,
    duration_ms: 1234,
    input_tokens: null,
    output_tokens: null,
    started_at: "2026-05-06T00:00:00Z",
    ...rowOverride,
  };
  return {
    query: vi.fn(async (sql: string) => {
      if (/SELECT \* FROM llm_call_log WHERE id/.test(sql)) {
        return { rows: [row] };
      }
      if (/SELECT \* FROM llm_call_log WHERE audit_id/.test(sql)) {
        return { rows: [{ ...row, id: "replay-row", op: "replay.cro.generate" }] };
      }
      return { rows: [] };
    }),
  } as unknown as Parameters<typeof replayCall>[0];
}

function makeAnthropic() {
  return {
    messages: {
      create: vi.fn(async () => ({
        content: [{ type: "text", text: '{"replayed": true}' }],
        usage: { input_tokens: 100, output_tokens: 50 },
        stop_reason: "end_turn",
      })),
    },
  } as unknown as Parameters<typeof replayCall>[1];
}

describe("replayCall", () => {
  afterEach(() => {
    for (const def of listPromptDefinitions()) {
      _setOverrideForTest(def.name, null);
    }
  });

  it("rejects Gemini calls — full input not captured", async () => {
    const db = makeDb({ provider: "gemini" });
    await expect(
      replayCall(db, makeAnthropic(), "call-1"),
    ).rejects.toThrow(/only supported for Claude/);
  });

  it("rejects image-bearing calls — bytes not persisted", async () => {
    const db = makeDb({
      input: JSON.stringify({
        system: "x",
        prompt: "y",
        maxTokens: 4096,
        imageCount: 3,
      }),
    });
    await expect(
      replayCall(db, makeAnthropic(), "call-1"),
    ).rejects.toThrow(/image-bearing/);
  });

  it("rejects calls with no captured prompt", async () => {
    const db = makeDb({ input: JSON.stringify({ system: "x" }) });
    await expect(
      replayCall(db, makeAnthropic(), "call-1"),
    ).rejects.toThrow(/no prompt/);
  });

  it("rejects when call_id not found", async () => {
    const db = {
      query: vi.fn(async () => ({ rows: [] })),
    } as unknown as Parameters<typeof replayCall>[0];
    await expect(
      replayCall(db, makeAnthropic(), "missing"),
    ).rejects.toThrow(/call not found: missing/);
  });

  it("uses the registry's current value when prompt_name is set", async () => {
    _setOverrideForTest("synthesis.system", "TUNED voice");
    const db = makeDb();
    const anthropic = makeAnthropic();
    const result = await replayCall(db, anthropic, "call-1");

    expect(result.systemUsed).toBe("TUNED voice");
    // The Anthropic SDK was called with the override system prompt.
    const createCall = (
      anthropic.messages.create as unknown as { mock: { calls: unknown[][] } }
    ).mock.calls[0]?.[0] as { system: string };
    expect(createCall.system).toBe("TUNED voice");
  });

  it("explicit systemOverride wins over the registry", async () => {
    _setOverrideForTest("synthesis.system", "REGISTRY");
    const db = makeDb();
    const result = await replayCall(db, makeAnthropic(), "call-1", {
      systemOverride: "EXPLICIT",
    });
    expect(result.systemUsed).toBe("EXPLICIT");
  });

  it("returns parsed output text + token counts", async () => {
    const db = makeDb();
    const result = await replayCall(db, makeAnthropic(), "call-1");
    expect(result.outputText).toBe('{"replayed": true}');
    expect(result.inputTokens).toBe(100);
    expect(result.outputTokens).toBe(50);
    expect(result.stopReason).toBe("end_turn");
    expect(result.replayCallId).toBe("replay-row");
  });
});
