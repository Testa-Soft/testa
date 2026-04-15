import { describe, it, expect, vi, beforeEach } from "vitest";
import { z } from "zod";
import { ToolRegistry } from "../../src/tools/tool-registry.js";
import { createPluginTool } from "../../src/tools/plugin-adapter.js";

/**
 * Creates a fake Anthropic messages client that always returns tool_use.
 */
function createAlwaysToolUseFake(maxCalls: number) {
  let callCount = 0;
  return {
    messages: {
      create: vi.fn(async () => {
        if (callCount >= maxCalls) {
          throw new Error(`Unexpected API call #${callCount}`);
        }
        callCount++;
        return {
          content: [
            {
              type: "tool_use" as const,
              id: `call-${callCount}`,
              name: "echo_tool",
              input: { msg: "hi" },
            },
          ],
          stop_reason: "tool_use",
        };
      }),
    },
  };
}

function makeEchoToolRegistry(): ToolRegistry {
  const tools = new ToolRegistry();
  tools.register(
    createPluginTool({
      name: "echo_tool",
      description: "Echoes input",
      inputSchema: z.object({ msg: z.string() }),
      execute: async (input) => ({ echoed: input.msg }),
    }),
  );
  return tools;
}

// Mock the Anthropic SDK module — vi.mock is hoisted automatically by vitest.
// Because ClaudeClient uses `new Anthropic(...)`, we mock with a class.
let fakeAnthropicInstance: ReturnType<typeof createAlwaysToolUseFake>;
vi.mock("@anthropic-ai/sdk", () => ({
  default: class FakeAnthropic {
    messages: ReturnType<typeof createAlwaysToolUseFake>["messages"];
    constructor() {
      this.messages = fakeAnthropicInstance.messages;
    }
  },
}));

describe("ClaudeClient maxRounds", () => {
  let ClaudeClient: typeof import("../../src/ai/claude-client.js").ClaudeClient;

  beforeEach(async () => {
    vi.resetModules();
    // Re-import ClaudeClient after resetting modules so it picks up the mock
    const mod = await import("../../src/ai/claude-client.js");
    ClaudeClient = mod.ClaudeClient;
  });

  it("stops after maxRounds iterations and throws AiError", async () => {
    fakeAnthropicInstance = createAlwaysToolUseFake(10);

    const client = new ClaudeClient();
    const tools = makeEchoToolRegistry();
    const maxRounds = 3;

    await expect(
      client.complete("test prompt", { tools, maxRounds }),
    ).rejects.toThrow("Max tool-calling rounds exceeded");

    // Should have made exactly maxRounds API calls
    expect(fakeAnthropicInstance.messages.create).toHaveBeenCalledTimes(
      maxRounds,
    );
  });

  it("defaults to MAX_TOOL_ROUNDS (20) when maxRounds is not specified", async () => {
    fakeAnthropicInstance = createAlwaysToolUseFake(25);

    const client = new ClaudeClient();
    const tools = makeEchoToolRegistry();

    await expect(
      client.complete("test prompt", { tools }),
    ).rejects.toThrow("Max tool-calling rounds exceeded");

    // Default MAX_TOOL_ROUNDS = 20
    expect(fakeAnthropicInstance.messages.create).toHaveBeenCalledTimes(20);
  });
});
