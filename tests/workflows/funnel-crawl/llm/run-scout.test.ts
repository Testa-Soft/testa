import { beforeEach, describe, expect, it, vi } from "vitest";
import type Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import {
  _resetWarnedKeysForTests,
  runScout,
  type ScoutSpec,
} from "../../../../src/workflows/funnel-crawl/llm/run-scout.js";
import type { PageSnapshot } from "../../../../src/workflows/funnel-crawl/types.js";

// Reset the warn-once dedupe set AND silence console.warn before every
// case so warn output doesn't leak between tests or into the test log.
// `vi.spyOn` returns the SAME spy on repeated calls, so we also need
// `mockClear()` to reset the accumulated call history.
beforeEach(() => {
  _resetWarnedKeysForTests();
  vi.spyOn(console, "warn").mockImplementation(() => {}).mockClear();
});

// ─── Fixture helpers ───

const TestOutputSchema = z.object({
  value: z.string(),
});

type TestOutput = z.infer<typeof TestOutputSchema>;

function makeSpec(
  overrides: Partial<ScoutSpec<TestOutput>> = {},
): ScoutSpec<TestOutput> {
  return {
    toolName: "test_scout",
    toolDescription: "A test scout",
    inputSchema: {
      type: "object",
      required: ["value"],
      properties: { value: { type: "string" } },
    },
    systemPrompt: "You are a test scout.",
    schema: TestOutputSchema,
    emptyFallback: () => ({ value: "empty" }),
    buildUserMessage: () => "Test prompt",
    ...overrides,
  };
}

function makeSnapshot(): PageSnapshot {
  return {
    title: "",
    headings: [],
    bodyText: "",
    elements: [],
    forms: [],
    links: [],
  };
}

interface FakeCreateResult {
  readonly content: ReadonlyArray<
    | { readonly type: "tool_use"; readonly name: string; readonly input: unknown }
    | { readonly type: "text"; readonly text: string }
  >;
}

function makeFakeClient(
  impl: (...args: unknown[]) => Promise<FakeCreateResult> | FakeCreateResult,
): Anthropic {
  return {
    messages: {
      create: vi.fn(impl),
    },
  } as unknown as Anthropic;
}

function toolUseResponse(input: unknown): FakeCreateResult {
  return {
    content: [{ type: "tool_use", name: "test_scout", input }],
  };
}

// ─── Tests ───

describe("runScout", () => {
  it("parses a valid tool_use response", async () => {
    const client = makeFakeClient(async () => toolUseResponse({ value: "hi" }));
    const result = await runScout(
      makeSpec(),
      makeSnapshot(),
      client,
      "claude-haiku-4-5",
    );
    expect(result).toEqual({ value: "hi" });
  });

  it("passes systemPrompt + toolName + userMessage correctly", async () => {
    const create = vi.fn(async () => toolUseResponse({ value: "ok" }));
    const client = { messages: { create } } as unknown as Anthropic;
    const spec = makeSpec({
      systemPrompt: "Prompt X",
      toolName: "scout_xyz",
      buildUserMessage: () => "custom message",
    });
    await runScout(spec, makeSnapshot(), client, "test-model");

    expect(create).toHaveBeenCalledTimes(1);
    const [callArgs] = create.mock.calls[0] as [
      {
        model: string;
        system: string;
        tools: Array<{ name: string }>;
        tool_choice: { type: string; name: string };
        messages: Array<{ role: string; content: string }>;
      },
    ];
    expect(callArgs.model).toBe("test-model");
    expect(callArgs.system).toBe("Prompt X");
    expect(callArgs.tools[0]!.name).toBe("scout_xyz");
    expect(callArgs.tool_choice).toEqual({ type: "tool", name: "scout_xyz" });
    expect(callArgs.messages[0]!.content).toBe("custom message");
  });

  it("returns empty fallback when schema parsing fails", async () => {
    const client = makeFakeClient(async () =>
      toolUseResponse({ wrong: "shape" }),
    );
    const result = await runScout(
      makeSpec(),
      makeSnapshot(),
      client,
      "model",
    );
    expect(result).toEqual({ value: "empty" });
  });

  it("returns empty fallback when no tool_use block is present", async () => {
    const client = makeFakeClient(async () => ({
      content: [{ type: "text", text: "hi" }],
    }));
    const result = await runScout(
      makeSpec(),
      makeSnapshot(),
      client,
      "model",
    );
    expect(result).toEqual({ value: "empty" });
  });

  it("returns empty fallback when the API throws a non-retryable error", async () => {
    const client = makeFakeClient(async () => {
      throw new Error("network fail");
    });
    const result = await runScout(
      makeSpec(),
      makeSnapshot(),
      client,
      "model",
    );
    expect(result).toEqual({ value: "empty" });
  });

  it("retries on 429 and succeeds on the second attempt", async () => {
    let call = 0;
    const create = vi.fn(async () => {
      call++;
      if (call === 1) {
        const err = Object.assign(new Error("rate limited"), { status: 429 });
        throw err;
      }
      return toolUseResponse({ value: "after-retry" });
    });
    const client = { messages: { create } } as unknown as Anthropic;
    const sleep = vi.fn(async () => {});
    const result = await runScout(
      makeSpec(),
      makeSnapshot(),
      client,
      "model",
      { sleep, backoffMs: () => 0, maxRetries: 3 },
    );
    expect(result).toEqual({ value: "after-retry" });
    expect(create).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledTimes(1);
  });

  it("retries on 529 up to maxRetries then returns empty fallback", async () => {
    const create = vi.fn(async () => {
      throw Object.assign(new Error("overloaded"), { status: 529 });
    });
    const client = { messages: { create } } as unknown as Anthropic;
    const sleep = vi.fn(async () => {});
    const result = await runScout(
      makeSpec(),
      makeSnapshot(),
      client,
      "model",
      { sleep, backoffMs: () => 0, maxRetries: 2 },
    );
    expect(result).toEqual({ value: "empty" });
    // maxRetries=2 → attempt=0 fail+retry, attempt=1 fail+retry, attempt=2 fail (final) → 3 calls, 2 sleeps
    expect(create).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it("does not retry on non-429/529 errors", async () => {
    const create = vi.fn(async () => {
      throw Object.assign(new Error("bad request"), { status: 400 });
    });
    const client = { messages: { create } } as unknown as Anthropic;
    const sleep = vi.fn(async () => {});
    const result = await runScout(
      makeSpec(),
      makeSnapshot(),
      client,
      "model",
      { sleep, backoffMs: () => 0, maxRetries: 5 },
    );
    expect(result).toEqual({ value: "empty" });
    expect(create).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  // ─── Loud-fail (warnOnce) ───

  it("warns once with 'no-tool-block' when the model returns no tool_use", async () => {
    const warn = vi.mocked(console.warn);
    const client = makeFakeClient(async () => ({
      content: [{ type: "text", text: "hi" }],
    }));
    await runScout(makeSpec(), makeSnapshot(), client, "model");
    expect(warn).toHaveBeenCalledTimes(1);
    const msg = warn.mock.calls[0]![0] as string;
    expect(msg).toContain("[scout:test_scout]");
    expect(msg).toContain("no-tool-block");
    expect(msg).toContain("text");
  });

  it("warns once with 'schema-parse' when the tool_use input is malformed", async () => {
    const warn = vi.mocked(console.warn);
    const client = makeFakeClient(async () =>
      toolUseResponse({ wrong: "shape" }),
    );
    await runScout(makeSpec(), makeSnapshot(), client, "model");
    expect(warn).toHaveBeenCalledTimes(1);
    const msg = warn.mock.calls[0]![0] as string;
    expect(msg).toContain("[scout:test_scout]");
    expect(msg).toContain("schema-parse");
    // The first Zod issue should reference the missing `value` field.
    expect(msg.toLowerCase()).toContain("value");
  });

  it("warns once with 'caught-error' when the API throws a non-retryable error", async () => {
    const warn = vi.mocked(console.warn);
    const client = makeFakeClient(async () => {
      throw new Error("Could not resolve authentication method");
    });
    await runScout(makeSpec(), makeSnapshot(), client, "model");
    expect(warn).toHaveBeenCalledTimes(1);
    const msg = warn.mock.calls[0]![0] as string;
    expect(msg).toContain("[scout:test_scout]");
    expect(msg).toContain("caught-error");
    expect(msg).toContain("Could not resolve authentication method");
  });

  it("warns once with 'retries-exhausted' after maxRetries 429s", async () => {
    const warn = vi.mocked(console.warn);
    const create = vi.fn(async () => {
      throw Object.assign(new Error("rate limited"), { status: 429 });
    });
    const client = { messages: { create } } as unknown as Anthropic;
    const sleep = vi.fn(async () => {});
    await runScout(makeSpec(), makeSnapshot(), client, "model", {
      sleep,
      backoffMs: () => 0,
      maxRetries: 2,
    });
    expect(warn).toHaveBeenCalledTimes(1);
    const msg = warn.mock.calls[0]![0] as string;
    expect(msg).toContain("[scout:test_scout]");
    expect(msg).toContain("retries-exhausted");
    expect(msg).toContain("429");
  });

  it("dedupes: two consecutive failures from the same scout warn once total", async () => {
    const warn = vi.mocked(console.warn);
    const client = makeFakeClient(async () => {
      throw new Error("boom");
    });
    await runScout(makeSpec(), makeSnapshot(), client, "model");
    await runScout(makeSpec(), makeSnapshot(), client, "model");
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("two different scouts failing the same way each warn once", async () => {
    const warn = vi.mocked(console.warn);
    const client = makeFakeClient(async () => {
      throw new Error("boom");
    });
    await runScout(
      makeSpec({ toolName: "scout_a" }),
      makeSnapshot(),
      client,
      "model",
    );
    await runScout(
      makeSpec({ toolName: "scout_b" }),
      makeSnapshot(),
      client,
      "model",
    );
    expect(warn).toHaveBeenCalledTimes(2);
    const names = warn.mock.calls.map((c) => c[0] as string).join("\n");
    expect(names).toContain("[scout:scout_a]");
    expect(names).toContain("[scout:scout_b]");
  });
});
