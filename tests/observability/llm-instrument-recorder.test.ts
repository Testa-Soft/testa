/**
 * Verifies that the recorder hook fires on success AND failure, and that
 * ambient context (from runWithLlmContext) is merged into the recorded
 * record so the cro/console layer can persist auditId without per-call-site
 * refactors.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  withLlmCall,
  setLlmCallRecorder,
  type LlmCallRecord,
} from "../../src/observability/llm-instrument.js";
import { runWithLlmContext } from "../../src/observability/llm-context.js";

describe("withLlmCall recorder", () => {
  afterEach(() => setLlmCallRecorder(null));

  it("invokes the recorder on success with output + duration", async () => {
    const seen: LlmCallRecord[] = [];
    setLlmCallRecorder((r) => {
      seen.push(r);
    });

    const result = await withLlmCall(
      { provider: "claude", model: "test", op: "unit", input: { p: "hi" } },
      async () => ({ ok: true, usage: { input_tokens: 10, output_tokens: 5 } }),
    );

    expect((result as { ok: boolean }).ok).toBe(true);
    expect(seen).toHaveLength(1);
    const record = seen[0]!;
    expect(record.outcome).toBe("ok");
    expect((record.output as { ok: boolean }).ok).toBe(true);
    expect(record.inputTokens).toBe(10);
    expect(record.outputTokens).toBe(5);
    expect(record.ctx.input).toEqual({ p: "hi" });
    expect(record.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("invokes the recorder on failure with classified outcome + the error", async () => {
    const seen: LlmCallRecord[] = [];
    setLlmCallRecorder((r) => {
      seen.push(r);
    });

    const boom = new Error("rate limit hit");
    await expect(
      withLlmCall(
        { provider: "claude", model: "test", op: "unit" },
        async () => {
          throw boom;
        },
      ),
    ).rejects.toThrow("rate limit hit");

    expect(seen).toHaveLength(1);
    expect(seen[0]!.outcome).toBe("rate_limit");
    expect(seen[0]!.error).toBe(boom);
  });

  it("merges ambient context — auditId set by runWithLlmContext flows through", async () => {
    const seen: LlmCallRecord[] = [];
    setLlmCallRecorder((r) => {
      seen.push(r);
    });

    await runWithLlmContext({ auditId: "aud-X" }, () =>
      withLlmCall(
        { provider: "gemini", model: "flash", op: "test" },
        async () => "ok",
      ),
    );

    expect(seen[0]!.ctx.auditId).toBe("aud-X");
  });

  it("explicit ctx field wins over ambient context", async () => {
    const seen: LlmCallRecord[] = [];
    setLlmCallRecorder((r) => {
      seen.push(r);
    });

    await runWithLlmContext({ auditId: "ambient" }, () =>
      withLlmCall(
        { provider: "claude", model: "m", op: "test", auditId: "explicit" },
        async () => "ok",
      ),
    );

    expect(seen[0]!.ctx.auditId).toBe("explicit");
  });

  it("recorder errors are absorbed — they do not break the request", async () => {
    setLlmCallRecorder(() => {
      throw new Error("recorder broke");
    });

    const result = await withLlmCall(
      { provider: "claude", model: "test", op: "unit" },
      async () => "all good",
    );

    expect(result).toBe("all good");
  });

  it("recorder is NOT invoked when not installed", async () => {
    setLlmCallRecorder(null);
    const result = await withLlmCall(
      { provider: "claude", model: "test", op: "unit" },
      async () => "no recorder",
    );
    expect(result).toBe("no recorder");
  });
});
