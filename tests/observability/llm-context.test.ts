/**
 * Verifies AsyncLocalStorage flows through nested promises and that
 * inner runWithLlmContext layers without clobbering outer fields.
 */

import { describe, expect, it } from "vitest";
import {
  runWithLlmContext,
  getAmbientLlmContext,
} from "../../src/observability/llm-context.js";

describe("runWithLlmContext", () => {
  it("returns the active context inside the callback", async () => {
    const seen = await runWithLlmContext(
      { auditId: "aud-1", jobId: "job-1" },
      async () => getAmbientLlmContext(),
    );
    expect(seen?.auditId).toBe("aud-1");
    expect(seen?.jobId).toBe("job-1");
  });

  it("returns undefined outside any wrap", () => {
    expect(getAmbientLlmContext()).toBeUndefined();
  });

  it("propagates through nested awaited promises", async () => {
    const result = await runWithLlmContext({ auditId: "outer" }, async () => {
      // Simulate the orchestrator awaiting an agent that awaits an SDK call.
      const inner = await Promise.resolve().then(() => getAmbientLlmContext());
      return inner?.auditId;
    });
    expect(result).toBe("outer");
  });

  it("nested wraps merge — inner ctx wins for fields it sets, outer fills the rest", async () => {
    const seen = await runWithLlmContext(
      { auditId: "outer-audit", jobId: "outer-job" },
      async () =>
        runWithLlmContext({ taskName: "inner-task" }, async () =>
          getAmbientLlmContext(),
        ),
    );
    expect(seen?.auditId).toBe("outer-audit");
    expect(seen?.jobId).toBe("outer-job");
    expect(seen?.taskName).toBe("inner-task");
  });

  it("nested wrap can override an outer field", async () => {
    const seen = await runWithLlmContext({ auditId: "outer" }, async () =>
      runWithLlmContext({ auditId: "inner" }, async () =>
        getAmbientLlmContext(),
      ),
    );
    expect(seen?.auditId).toBe("inner");
  });

  it("contexts are isolated across concurrent runs", async () => {
    const [a, b] = await Promise.all([
      runWithLlmContext({ auditId: "A" }, async () => {
        // Yield to scheduler to ensure no leakage between fibers.
        await new Promise((r) => setTimeout(r, 5));
        return getAmbientLlmContext()?.auditId;
      }),
      runWithLlmContext({ auditId: "B" }, async () => {
        await new Promise((r) => setTimeout(r, 5));
        return getAmbientLlmContext()?.auditId;
      }),
    ]);
    expect(a).toBe("A");
    expect(b).toBe("B");
  });
});
