/**
 * Provider factory for Mastra agents. Builds AI SDK language models from the
 * SAME env vars and routing rules the existing engine uses, so a Mastra agent
 * and `generateWithClaude` / `generateWithGeminiVertex` hit the same accounts:
 *
 *   Claude  `LLM_PROVIDER=direct` (default) -> @ai-sdk/anthropic, `ANTHROPIC_API_KEY`
 *           `LLM_PROVIDER=bedrock`          -> @ai-sdk/amazon-bedrock, `BEDROCK_REGION`
 *                                              (default eu-central-1), `AWS_ACCESS_KEY_ID`
 *                                              / `AWS_SECRET_ACCESS_KEY` / `AWS_SESSION_TOKEN`,
 *                                              model id through `bedrockModelId()`.
 *   Gemini  precedence of `createGeminiClient()` (gemini.ts `resolveMode`):
 *           `GOOGLE_VERTEX_PROJECT`    -> vertex-sa (ADC / `GOOGLE_APPLICATION_CREDENTIALS`
 *                                         / `GOOGLE_VERTEX_SA_JSON`, `GOOGLE_VERTEX_LOCATION`)
 *           `GEMINI_VERTEX_API_KEY`    -> Vertex Express
 *           `GEMINI_API_KEY_NEW|GEMINI_API_KEY` -> public Gemini API
 *
 * Every model is returned wrapped by the recording middleware, so each call
 * goes through `withLlmCall` (concurrency gate, metrics, `llm_call_log`).
 */

import { createAmazonBedrock } from '@ai-sdk/amazon-bedrock';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createVertex } from '@ai-sdk/google-vertex';
import { resolveAnthropicProvider } from '../ai/anthropic-provider.js';
import { bedrockModelId } from '../config.js';
import { materializeVertexServiceAccount, resolveMode } from '../cro/shared/gemini.js';
import { type RecordingOptions, withLlmRecording } from './recording.js';

type FetchFn = typeof globalThis.fetch;
type AnthropicModel = ReturnType<ReturnType<typeof createAnthropic>['languageModel']>;
/** The AI SDK v7 (spec v4) language model type Mastra agents accept. */
export type TestaLanguageModel = AnthropicModel;

const DEFAULT_BEDROCK_REGION = 'eu-central-1';
const DEFAULT_VERTEX_LOCATION = 'us-central1';

export interface ModelRequest {
  /** `claude` follows LLM_PROVIDER (direct | bedrock); `gemini` follows gemini.ts routing. */
  readonly family: 'claude' | 'gemini';
  /** Public model id, e.g. `claude-sonnet-4-5-20250929` or `gemini-3.5-flash`. */
  readonly model: string;
  /** Logical operation recorded in llm_call_log (e.g. `mastra.visual-analyst`). */
  readonly op: string;
  /** Prompt-registry name, so the console can show and replay the call. */
  readonly promptName?: string;
  /** Test seam: replaces global fetch for the underlying provider. */
  readonly fetch?: FetchFn;
  /** Override LLM_PROVIDER for Claude. */
  readonly claudeTransport?: 'direct' | 'bedrock';
}

function requireEnv(name: string, hint: string): string {
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`${name} is required ${hint}`);
  return v;
}

function createClaudeDirect(model: string, fetch?: FetchFn): AnthropicModel {
  const apiKey = requireEnv('ANTHROPIC_API_KEY', 'for LLM_PROVIDER=direct');
  return createAnthropic({ apiKey, ...(fetch ? { fetch } : {}) }).languageModel(model);
}

/** Same rule as `createAnthropicClient`: `??`, so a blank BEDROCK_REGION stays blank. */
export function bedrockRegion(): string {
  return process.env['BEDROCK_REGION']?.trim() ?? DEFAULT_BEDROCK_REGION;
}

function createClaudeBedrock(model: string, fetch?: FetchFn): AnthropicModel {
  const region = bedrockRegion();
  const bedrock = createAmazonBedrock({ region, ...(fetch ? { fetch } : {}) });
  return bedrock.languageModel(bedrockModelId(model)) as unknown as AnthropicModel;
}

function createGemini(model: string, fetch?: FetchFn): AnthropicModel {
  const mode = resolveMode();
  if (mode === 'vertex-sa') {
    materializeVertexServiceAccount();
    const project = requireEnv('GOOGLE_VERTEX_PROJECT', 'for Gemini vertex-sa mode');
    const location = process.env['GOOGLE_VERTEX_LOCATION']?.trim() || DEFAULT_VERTEX_LOCATION;
    // No apiKey here: project/location and Express apiKey are mutually exclusive.
    return createVertex({ project, location, ...(fetch ? { fetch } : {}) }).languageModel(
      model,
    ) as unknown as AnthropicModel;
  }
  if (mode === 'vertex') {
    const apiKey = requireEnv('GEMINI_VERTEX_API_KEY', 'for Gemini Vertex Express mode');
    return createVertex({ apiKey, ...(fetch ? { fetch } : {}) }).languageModel(
      model,
    ) as unknown as AnthropicModel;
  }
  const apiKey =
    process.env['GEMINI_API_KEY_NEW']?.trim() || process.env['GEMINI_API_KEY']?.trim() || '';
  if (!apiKey) throw new Error('GEMINI_API_KEY_NEW is required for Gemini direct mode');
  return createGoogleGenerativeAI({ apiKey, ...(fetch ? { fetch } : {}) }).languageModel(
    model,
  ) as unknown as AnthropicModel;
}

/** Which transport a request resolves to (exposed for tests and logging). */
export function resolveTransport(
  req: Pick<ModelRequest, 'family' | 'claudeTransport'>,
): 'anthropic' | 'bedrock' | 'gemini-direct' | 'gemini-vertex' | 'gemini-vertex-express' {
  if (req.family === 'gemini') {
    const mode = resolveMode();
    return mode === 'vertex-sa'
      ? 'gemini-vertex'
      : mode === 'vertex'
        ? 'gemini-vertex-express'
        : 'gemini-direct';
  }
  return resolveAnthropicProvider(req.claudeTransport) === 'bedrock' ? 'bedrock' : 'anthropic';
}

/** Build a recorded AI SDK language model for a Mastra agent. */
export function createLanguageModel(req: ModelRequest): TestaLanguageModel {
  const raw =
    req.family === 'gemini'
      ? createGemini(req.model, req.fetch)
      : resolveAnthropicProvider(req.claudeTransport) === 'bedrock'
        ? createClaudeBedrock(req.model, req.fetch)
        : createClaudeDirect(req.model, req.fetch);
  const recording: RecordingOptions = {
    // Bedrock is still Claude for the console/replay (provider column).
    provider: req.family === 'gemini' ? 'gemini' : 'claude',
    model: req.model,
    op: req.op,
    ...(req.promptName ? { promptName: req.promptName } : {}),
  };
  return withLlmRecording(raw, recording);
}
