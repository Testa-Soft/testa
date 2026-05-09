import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { bedrockModelId } from "../../src/config.js";

const ENV_VARS = ["LLM_PROVIDER", "BEDROCK_REGION", "ANTHROPIC_API_KEY"] as const;

describe("bedrockModelId", () => {
  let original: Record<string, string | undefined>;

  beforeEach(() => {
    original = Object.fromEntries(
      ENV_VARS.map((k) => [k, process.env[k]]),
    );
    for (const k of ENV_VARS) delete process.env[k];
  });

  afterEach(() => {
    for (const k of ENV_VARS) {
      if (original[k] === undefined) delete process.env[k];
      else process.env[k] = original[k];
    }
  });

  it("translates a public Sonnet id to the eu cross-region inference profile", () => {
    process.env["BEDROCK_REGION"] = "eu-central-1";
    expect(bedrockModelId("claude-sonnet-4-5-20250929")).toBe(
      "eu.anthropic.claude-sonnet-4-5-20250929-v1:0",
    );
  });

  it("respects us-* regions", () => {
    process.env["BEDROCK_REGION"] = "us-east-1";
    expect(bedrockModelId("claude-sonnet-4-5-20250929")).toBe(
      "us.anthropic.claude-sonnet-4-5-20250929-v1:0",
    );
  });

  it("falls back to eu when BEDROCK_REGION is unset", () => {
    expect(bedrockModelId("claude-haiku-4-5-20251001")).toBe(
      "eu.anthropic.claude-haiku-4-5-20251001-v1:0",
    );
  });

  it("is idempotent on already-translated cross-region ids", () => {
    const id = "eu.anthropic.claude-sonnet-4-5-20250929-v1:0";
    expect(bedrockModelId(id)).toBe(id);
  });

  it("is idempotent on bare Bedrock ids", () => {
    const id = "anthropic.claude-sonnet-4-5-20250929-v1:0";
    expect(bedrockModelId(id)).toBe(id);
  });

  it("translates apac region prefix", () => {
    process.env["BEDROCK_REGION"] = "ap-northeast-1";
    expect(bedrockModelId("claude-sonnet-4-5-20250929")).toBe(
      "apac.anthropic.claude-sonnet-4-5-20250929-v1:0",
    );
  });
});

describe("createAnthropicClient", () => {
  let original: Record<string, string | undefined>;

  beforeEach(() => {
    original = Object.fromEntries(
      ENV_VARS.map((k) => [k, process.env[k]]),
    );
    for (const k of ENV_VARS) delete process.env[k];
  });

  afterEach(() => {
    for (const k of ENV_VARS) {
      if (original[k] === undefined) delete process.env[k];
      else process.env[k] = original[k];
    }
  });

  it("returns a direct-API client when LLM_PROVIDER is unset and no override", async () => {
    process.env["ANTHROPIC_API_KEY"] = "sk-ant-test";
    const { createAnthropicClient } = await import(
      "../../src/ai/anthropic-provider.js"
    );
    const client = createAnthropicClient();
    // Direct Anthropic clients have a baseURL pointing at api.anthropic.com.
    // Bedrock clients have a baseURL containing "bedrock-runtime".
    const baseURL = (client as unknown as { baseURL?: string }).baseURL ?? "";
    expect(baseURL.includes("anthropic.com")).toBe(true);
    expect(baseURL.includes("bedrock-runtime")).toBe(false);
  });

  it("returns a Bedrock-routed client when LLM_PROVIDER=bedrock", async () => {
    process.env["LLM_PROVIDER"] = "bedrock";
    process.env["BEDROCK_REGION"] = "eu-central-1";
    process.env["AWS_ACCESS_KEY_ID"] = "AKIA-test";
    process.env["AWS_SECRET_ACCESS_KEY"] = "test-secret";
    const { createAnthropicClient } = await import(
      "../../src/ai/anthropic-provider.js"
    );
    const client = createAnthropicClient();
    const baseURL = (client as unknown as { baseURL?: string }).baseURL ?? "";
    expect(baseURL.includes("bedrock-runtime")).toBe(true);
  });

  it("explicit provider override beats env", async () => {
    process.env["LLM_PROVIDER"] = "bedrock";
    process.env["ANTHROPIC_API_KEY"] = "sk-ant-test";
    const { createAnthropicClient } = await import(
      "../../src/ai/anthropic-provider.js"
    );
    const client = createAnthropicClient({ provider: "direct" });
    const baseURL = (client as unknown as { baseURL?: string }).baseURL ?? "";
    expect(baseURL.includes("anthropic.com")).toBe(true);
  });
});
