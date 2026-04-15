import { describe, it, expect, vi, beforeEach } from "vitest";
import { z } from "zod";
import { ToolRegistry } from "../../src/tools/tool-registry.js";
import { createPluginTool } from "../../src/tools/plugin-adapter.js";
import { createAgentContext } from "../../src/core/agent-context.js";
import type { AgentContext } from "../../src/core/types.js";
import type { ClaudeClient } from "../../src/ai/claude-client.js";

// ─── Helpers ───

const OutputSchema = z.object({
  findings: z.array(z.string()),
  score: z.number(),
});

const InputSchema = z.object({
  url: z.string(),
});

type TestInput = z.infer<typeof InputSchema>;
type TestOutput = z.infer<typeof OutputSchema>;

function makeContext(params: Record<string, unknown> = {}): AgentContext {
  return createAgentContext({
    runId: "test-run-1",
    workflowName: "test-workflow",
    params,
  });
}

function makeMockClaude(response: string): ClaudeClient {
  return {
    complete: vi.fn().mockResolvedValue(response),
    completeStructured: vi.fn(),
  } as unknown as ClaudeClient;
}

function makeToolRegistry(): ToolRegistry {
  const tools = new ToolRegistry();
  tools.register(
    createPluginTool({
      name: "test_tool",
      description: "A test tool",
      inputSchema: z.object({ query: z.string() }),
      execute: async (input) => ({ result: `processed: ${input.query}` }),
    }),
  );
  return tools;
}

// ─── Tests ───

describe("createAgentLoopStep", () => {
  let createAgentLoopStep: typeof import("../../src/ai/agent-loop-step.js").createAgentLoopStep;

  beforeEach(async () => {
    vi.resetModules();
    const mod = await import("../../src/ai/agent-loop-step.js");
    createAgentLoopStep = mod.createAgentLoopStep;
  });

  it("happy path: returns parsed output and calls cleanup", async () => {
    const validOutput: TestOutput = { findings: ["issue1", "issue2"], score: 85 };
    const mockClaude = makeMockClaude(JSON.stringify(validOutput));
    const createToolsFn = vi.fn().mockReturnValue(makeToolRegistry());
    const cleanupFn = vi.fn().mockResolvedValue(undefined);

    const step = createAgentLoopStep<TestInput, TestOutput>(mockClaude, {
      id: "analyze",
      name: "Analyze",
      inputSchema: InputSchema,
      outputSchema: OutputSchema,
      systemPrompt: "You are an analyst.",
      promptTemplate: "Analyze {{url}}",
      buildVariables: (input) => ({ url: input.url }),
      createTools: createToolsFn,
      cleanup: cleanupFn,
    });

    const context = makeContext();
    const result = await step.execute({ url: "https://example.com" }, context);

    // Verify output
    expect(result).toEqual(validOutput);

    // Verify createTools was called once
    expect(createToolsFn).toHaveBeenCalledTimes(1);
    expect(createToolsFn).toHaveBeenCalledWith(
      { url: "https://example.com" },
      context,
    );

    // Verify ClaudeClient.complete was called with rendered prompt and options
    expect(mockClaude.complete).toHaveBeenCalledTimes(1);
    const [prompt, options] = (mockClaude.complete as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(prompt).toBe("Analyze https://example.com");
    expect(options.system).toBe("You are an analyst.");
    expect(options.tools).toBeInstanceOf(ToolRegistry);

    // Verify cleanup was called
    expect(cleanupFn).toHaveBeenCalledTimes(1);
  });

  it("throws AiError when output does not match schema", async () => {
    const invalidOutput = { wrong: "shape" };
    const mockClaude = makeMockClaude(JSON.stringify(invalidOutput));

    const step = createAgentLoopStep<TestInput, TestOutput>(mockClaude, {
      id: "analyze",
      name: "Analyze",
      inputSchema: InputSchema,
      outputSchema: OutputSchema,
      systemPrompt: "You are an analyst.",
      promptTemplate: "Analyze {{url}}",
      buildVariables: (input) => ({ url: input.url }),
      createTools: () => makeToolRegistry(),
    });

    const err = await step
      .execute({ url: "https://example.com" }, makeContext())
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(Error);
    expect((err as Error).name).toBe("AiError");
    expect((err as Error).message).toMatch(/output doesn't match schema/);
  });

  it("throws AiError when response contains no JSON", async () => {
    const mockClaude = makeMockClaude(
      "I analyzed the page and found several issues but here are my thoughts in plain text.",
    );

    const step = createAgentLoopStep<TestInput, TestOutput>(mockClaude, {
      id: "analyze",
      name: "Analyze",
      inputSchema: InputSchema,
      outputSchema: OutputSchema,
      systemPrompt: "You are an analyst.",
      promptTemplate: "Analyze {{url}}",
      buildVariables: (input) => ({ url: input.url }),
      createTools: () => makeToolRegistry(),
    });

    const err = await step
      .execute({ url: "https://example.com" }, makeContext())
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(Error);
    expect((err as Error).name).toBe("AiError");
    expect((err as Error).message).toMatch(/without JSON output/);
  });

  it("calls cleanup even when complete() throws", async () => {
    const mockClaude = {
      complete: vi.fn().mockRejectedValue(new Error("API down")),
      completeStructured: vi.fn(),
    } as unknown as ClaudeClient;

    const cleanupFn = vi.fn().mockResolvedValue(undefined);

    const step = createAgentLoopStep<TestInput, TestOutput>(mockClaude, {
      id: "analyze",
      name: "Analyze",
      inputSchema: InputSchema,
      outputSchema: OutputSchema,
      systemPrompt: "You are an analyst.",
      promptTemplate: "Analyze {{url}}",
      buildVariables: (input) => ({ url: input.url }),
      createTools: () => makeToolRegistry(),
      cleanup: cleanupFn,
    });

    await expect(
      step.execute({ url: "https://example.com" }, makeContext()),
    ).rejects.toThrow("API down");

    // Cleanup must still have been called
    expect(cleanupFn).toHaveBeenCalledTimes(1);
  });

  it("warns but does not throw when cleanup itself fails", async () => {
    const validOutput: TestOutput = { findings: ["ok"], score: 50 };
    const mockClaude = makeMockClaude(JSON.stringify(validOutput));
    const consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const cleanupFn = vi.fn().mockRejectedValue(new Error("Cleanup boom"));

    const step = createAgentLoopStep<TestInput, TestOutput>(mockClaude, {
      id: "analyze",
      name: "Analyze",
      inputSchema: InputSchema,
      outputSchema: OutputSchema,
      systemPrompt: "You are an analyst.",
      promptTemplate: "Analyze {{url}}",
      buildVariables: (input) => ({ url: input.url }),
      createTools: () => makeToolRegistry(),
      cleanup: cleanupFn,
    });

    // Should not throw despite cleanup failure
    const result = await step.execute(
      { url: "https://example.com" },
      makeContext(),
    );
    expect(result).toEqual(validOutput);

    // Console.warn should have been called with the cleanup error
    expect(consoleWarnSpy).toHaveBeenCalledTimes(1);
    expect(consoleWarnSpy.mock.calls[0]![0]).toContain("cleanup failed");
    expect(consoleWarnSpy.mock.calls[0]![0]).toContain("Cleanup boom");

    consoleWarnSpy.mockRestore();
  });

  it("renders buildVariables into the prompt template", async () => {
    const validOutput: TestOutput = { findings: ["x"], score: 99 };
    const mockClaude = makeMockClaude(JSON.stringify(validOutput));

    const step = createAgentLoopStep<TestInput, TestOutput>(mockClaude, {
      id: "analyze",
      name: "Analyze",
      inputSchema: InputSchema,
      outputSchema: OutputSchema,
      systemPrompt: "System.",
      promptTemplate: "Check {{url}} for issues and report {{url}} findings",
      buildVariables: (input) => ({ url: input.url }),
      createTools: () => makeToolRegistry(),
    });

    await step.execute({ url: "https://test.dev" }, makeContext());

    const [prompt] = (mockClaude.complete as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(prompt).toBe(
      "Check https://test.dev for issues and report https://test.dev findings",
    );
  });

  it("uses JSON-stringified input as default variable when buildVariables is not provided", async () => {
    const validOutput: TestOutput = { findings: [], score: 0 };
    const mockClaude = makeMockClaude(JSON.stringify(validOutput));

    const step = createAgentLoopStep<TestInput, TestOutput>(mockClaude, {
      id: "analyze",
      name: "Analyze",
      inputSchema: InputSchema,
      outputSchema: OutputSchema,
      systemPrompt: "System.",
      promptTemplate: "Process this: {{input}}",
      // No buildVariables — should default to JSON.stringify(input)
      createTools: () => makeToolRegistry(),
    });

    const input: TestInput = { url: "https://default.test" };
    await step.execute(input, makeContext());

    const [prompt] = (mockClaude.complete as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(prompt).toBe(`Process this: ${JSON.stringify(input, null, 2)}`);
  });

  it("passes completionOptions to claude.complete()", async () => {
    const validOutput: TestOutput = { findings: [], score: 0 };
    const mockClaude = makeMockClaude(JSON.stringify(validOutput));

    const step = createAgentLoopStep<TestInput, TestOutput>(mockClaude, {
      id: "analyze",
      name: "Analyze",
      inputSchema: InputSchema,
      outputSchema: OutputSchema,
      systemPrompt: "System.",
      promptTemplate: "Analyze {{input}}",
      createTools: () => makeToolRegistry(),
      completionOptions: {
        maxTokens: 8192,
        temperature: 0.5,
        maxRounds: 50,
      },
    });

    await step.execute({ url: "https://example.com" }, makeContext());

    const [, options] = (mockClaude.complete as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(options.maxTokens).toBe(8192);
    expect(options.temperature).toBe(0.5);
    expect(options.maxRounds).toBe(50);
  });

  it("exposes correct step metadata from definition", () => {
    const mockClaude = makeMockClaude("{}");

    const step = createAgentLoopStep<TestInput, TestOutput>(mockClaude, {
      id: "my-step",
      name: "My Step",
      description: "A description",
      dependencies: ["dep-a", "dep-b"],
      inputSchema: InputSchema,
      outputSchema: OutputSchema,
      continueOnFailure: true,
      retries: 3,
      systemPrompt: "System.",
      promptTemplate: "Go.",
      createTools: () => makeToolRegistry(),
    });

    expect(step.id).toBe("my-step");
    expect(step.name).toBe("My Step");
    expect(step.description).toBe("A description");
    expect(step.dependencies).toEqual(["dep-a", "dep-b"]);
    expect(step.continueOnFailure).toBe(true);
    expect(step.retries).toBe(3);
  });

  it("defaults dependencies to empty array when not provided", () => {
    const mockClaude = makeMockClaude("{}");

    const step = createAgentLoopStep<TestInput, TestOutput>(mockClaude, {
      id: "no-deps",
      name: "No Deps",
      inputSchema: InputSchema,
      outputSchema: OutputSchema,
      systemPrompt: "System.",
      promptTemplate: "Go.",
      createTools: () => makeToolRegistry(),
    });

    expect(step.dependencies).toEqual([]);
  });

  it("supports async createTools factory", async () => {
    const validOutput: TestOutput = { findings: [], score: 0 };
    const mockClaude = makeMockClaude(JSON.stringify(validOutput));

    const asyncCreateTools = vi.fn().mockImplementation(async () => {
      // Simulate async resource setup (e.g., launching a browser)
      await new Promise((r) => setTimeout(r, 5));
      return makeToolRegistry();
    });

    const step = createAgentLoopStep<TestInput, TestOutput>(mockClaude, {
      id: "async-tools",
      name: "Async Tools",
      inputSchema: InputSchema,
      outputSchema: OutputSchema,
      systemPrompt: "System.",
      promptTemplate: "Go: {{input}}",
      createTools: asyncCreateTools,
    });

    const result = await step.execute(
      { url: "https://example.com" },
      makeContext(),
    );

    expect(result).toEqual(validOutput);
    expect(asyncCreateTools).toHaveBeenCalledTimes(1);
  });

  it("extracts JSON from markdown code blocks in response", async () => {
    const validOutput: TestOutput = { findings: ["found"], score: 77 };
    const markdownResponse = `Here are my findings:\n\n\`\`\`json\n${JSON.stringify(validOutput)}\n\`\`\`\n\nHope that helps!`;
    const mockClaude = makeMockClaude(markdownResponse);

    const step = createAgentLoopStep<TestInput, TestOutput>(mockClaude, {
      id: "markdown",
      name: "Markdown",
      inputSchema: InputSchema,
      outputSchema: OutputSchema,
      systemPrompt: "System.",
      promptTemplate: "Analyze {{input}}",
      createTools: () => makeToolRegistry(),
    });

    const result = await step.execute(
      { url: "https://example.com" },
      makeContext(),
    );
    expect(result).toEqual(validOutput);
  });
});
