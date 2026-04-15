import { describe, it, expect, vi } from "vitest";
import { z } from "zod";
import { WorkflowBuilder } from "../../src/core/workflow-builder.js";
import { WorkflowEngine } from "../../src/core/workflow-engine.js";
import type { WorkflowStep } from "../../src/core/types.js";

function makeStep(
  id: string,
  deps: string[] = [],
  options: { fail?: boolean; continueOnFailure?: boolean; delay?: number } = {},
): WorkflowStep {
  return {
    id,
    name: id,
    dependencies: deps,
    inputSchema: z.unknown(),
    outputSchema: z.unknown(),
    continueOnFailure: options.continueOnFailure,
    async execute() {
      if (options.delay) {
        await new Promise((r) => setTimeout(r, options.delay));
      }
      if (options.fail) throw new Error(`${id} failed`);
      return { step: id };
    },
  };
}

describe("WorkflowEngine", () => {
  it("runs single step workflow", async () => {
    const workflow = new WorkflowBuilder("test")
      .description("test")
      .input(z.object({}))
      .step(makeStep("a"))
      .build();

    const engine = new WorkflowEngine();
    const run = await engine.run(workflow, {});

    expect(run.status).toBe("completed");
    expect(run.results.get("a")?.status).toBe("completed");
    expect(run.results.get("a")?.output).toEqual({ step: "a" });
  });

  it("runs parallel steps in same layer", async () => {
    const order: string[] = [];
    const aStep = makeStep("a", [], { delay: 10 });
    const bStep = makeStep("b", [], { delay: 10 });

    // Wrap to track completion order
    const origA = aStep.execute;
    const origB = bStep.execute;
    (aStep as any).execute = async (...args: any[]) => {
      const r = await origA.apply(aStep, args);
      order.push("a");
      return r;
    };
    (bStep as any).execute = async (...args: any[]) => {
      const r = await origB.apply(bStep, args);
      order.push("b");
      return r;
    };

    const workflow = new WorkflowBuilder("test")
      .description("test")
      .input(z.object({}))
      .step(aStep)
      .step(bStep)
      .build();

    const engine = new WorkflowEngine();
    const run = await engine.run(workflow, {});

    expect(run.status).toBe("completed");
    expect(run.results.size).toBe(2);
  });

  it("respects DAG dependencies", async () => {
    const order: string[] = [];

    const step = (id: string, deps: string[]): WorkflowStep => ({
      id,
      name: id,
      dependencies: deps,
      inputSchema: z.unknown(),
      outputSchema: z.unknown(),
      async execute() {
        order.push(id);
        return { step: id };
      },
    });

    const workflow = new WorkflowBuilder("test")
      .description("test")
      .input(z.object({}))
      .step(step("a", []))
      .step(step("b", []))
      .step(step("c", ["a", "b"]))
      .build();

    const engine = new WorkflowEngine();
    const run = await engine.run(workflow, {});

    expect(run.status).toBe("completed");
    // c must come after a and b
    expect(order.indexOf("c")).toBeGreaterThan(order.indexOf("a"));
    expect(order.indexOf("c")).toBeGreaterThan(order.indexOf("b"));
  });

  it("halts on fatal step failure", async () => {
    const workflow = new WorkflowBuilder("test")
      .description("test")
      .input(z.object({}))
      .step(makeStep("a", [], { fail: true }))
      .step(makeStep("b", ["a"]))
      .build();

    const engine = new WorkflowEngine();
    const run = await engine.run(workflow, {});

    expect(run.status).toBe("failed");
    expect(run.results.get("a")?.status).toBe("failed");
  });

  it("continues on non-fatal step failure", async () => {
    const workflow = new WorkflowBuilder("test")
      .description("test")
      .input(z.object({}))
      .step(makeStep("a", [], { fail: true, continueOnFailure: true }))
      .step(makeStep("b"))
      .build();

    const engine = new WorkflowEngine();
    const run = await engine.run(workflow, {});

    expect(run.status).toBe("completed");
    expect(run.results.get("a")?.status).toBe("failed");
    expect(run.results.get("b")?.status).toBe("completed");
  });

  it("calls onStepStart and onStepComplete callbacks", async () => {
    const starts: string[] = [];
    const completions: string[] = [];

    const engine = new WorkflowEngine({
      onStepStart: (id) => starts.push(id),
      onStepComplete: (id) => completions.push(id),
    });

    const workflow = new WorkflowBuilder("test")
      .description("test")
      .input(z.object({}))
      .step(makeStep("a"))
      .build();

    await engine.run(workflow, {});

    expect(starts).toContain("a");
    expect(completions).toContain("a");
  });
});
