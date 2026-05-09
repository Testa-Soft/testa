/**
 * Anthropic client factory with Bedrock support.
 *
 * Returns an `Anthropic`-shaped client whose `messages.create()` works
 * the same way regardless of underlying transport. When provider is
 * "bedrock", the factory wraps `AnthropicBedrock` and auto-translates the
 * `model` string (e.g. `claude-sonnet-4-5-20250929` →
 * `eu.anthropic.claude-sonnet-4-5-20250929-v1:0`) so call sites stay
 * unchanged.
 *
 * Why route through Bedrock at all: the public Anthropic API shares
 * global capacity that congests during US business hours. Bedrock has
 * separate per-AWS-account quota in `eu-central-1` (closest region to
 * Lithuania) which is the headroom we actually need.
 *
 * Per-call override exists so that less rate-pressured paths (e.g. the
 * funnel-crawl Haiku tool loop) can stay on the direct API while the
 * Sonnet analytical paths route through Bedrock.
 */

import Anthropic from "@anthropic-ai/sdk";
import { AnthropicBedrock } from "@anthropic-ai/bedrock-sdk";
import { bedrockModelId } from "../config.js";

export type AnthropicProvider = "direct" | "bedrock";

export interface CreateAnthropicClientOptions {
  /**
   * Override the env-driven provider. Defaults to `LLM_PROVIDER` env, then
   * `direct` when not set.
   */
  readonly provider?: AnthropicProvider;
  /** Direct mode only — defaults to `ANTHROPIC_API_KEY` env. */
  readonly apiKey?: string;
  /** Bedrock mode only — defaults to `BEDROCK_REGION` env, then `eu-central-1`. */
  readonly region?: string;
}

/**
 * Returns an `Anthropic`-shaped client. Cast through `unknown` is safe at
 * runtime because both `Anthropic` and `AnthropicBedrock` extend
 * `BaseAnthropic` and share the same `messages` resource module surface.
 */
export function createAnthropicClient(
  opts: CreateAnthropicClientOptions = {},
): Anthropic {
  const provider = opts.provider ?? envProvider() ?? "direct";

  // Diagnostic — visible in dev/probe runs only when DEBUG_ANTHROPIC_PROVIDER=1.
  if (process.env["DEBUG_ANTHROPIC_PROVIDER"] === "1") {
    console.log(
      `[anthropic-provider] resolved provider=${provider} (override=${opts.provider ?? "none"}, env=${process.env["LLM_PROVIDER"] ?? "none"})`,
    );
  }

  if (provider === "bedrock") {
    const region =
      opts.region ?? process.env["BEDROCK_REGION"]?.trim() ?? "eu-central-1";
    const bedrock = new AnthropicBedrock({ awsRegion: region });
    return wrapBedrockMessageCreate(bedrock);
  }

  const apiKey = opts.apiKey ?? process.env["ANTHROPIC_API_KEY"];
  return new Anthropic({ apiKey });
}

/**
 * Returns the configured provider for a given call site, taking optional
 * override into account. Useful for non-Anthropic-typed code paths that
 * need to know whether the in-process client routes via Bedrock (e.g. for
 * provider-specific feature flags or pricing math).
 */
export function resolveAnthropicProvider(
  override?: AnthropicProvider,
): AnthropicProvider {
  return override ?? envProvider() ?? "direct";
}

function envProvider(): AnthropicProvider | undefined {
  const v = process.env["LLM_PROVIDER"]?.trim().toLowerCase();
  if (v === "bedrock" || v === "direct") return v;
  return undefined;
}

/**
 * Patches the `messages.create` method on a Bedrock client instance so it
 * automatically translates the public Anthropic model id (the form
 * everyone in the codebase uses) into the Bedrock cross-region inference
 * profile id at request time. Idempotent — already-translated ids pass
 * through `bedrockModelId` untouched.
 */
function wrapBedrockMessageCreate(client: AnthropicBedrock): Anthropic {
  type CreateFn = (
    body: { model: string; [k: string]: unknown },
    opts?: unknown,
  ) => unknown;

  const messages = client.messages as unknown as { create: CreateFn };
  const originalCreate = messages.create.bind(messages) as CreateFn;

  messages.create = ((
    body: { model: string; [k: string]: unknown },
    opts?: unknown,
  ) =>
    originalCreate(
      { ...body, model: bedrockModelId(body.model) },
      opts,
    )) as CreateFn;

  return client as unknown as Anthropic;
}
