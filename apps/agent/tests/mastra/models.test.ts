/**
 * Condition 2: Claude direct, Claude via Bedrock and Gemini all work through AI
 * SDK providers built from the existing env vars. No live calls: each provider
 * gets a capturing fetch that returns a canned response, and we assert the
 * request URL, model id and auth header. Vertex service-account mode uses
 * google-auth-library (token fetch outside our fetch), so it is wiring-only.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { bedrockRegion, createLanguageModel, resolveTransport } from '../../src/mastra/models.js';

const PROMPT = [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'hi' }] }];

interface Captured {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

function capturingFetch(responseBody: unknown): { fetch: typeof fetch; calls: Captured[] } {
  const calls: Captured[] = [];
  const f = vi.fn(async (input: unknown, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => {
      headers[k.toLowerCase()] = v;
    });
    calls.push({
      url: String(input instanceof Request ? input.url : input),
      headers,
      body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
    });
    return new Response(JSON.stringify(responseBody), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;
  return { fetch: f, calls };
}

const ANTHROPIC_OK = {
  id: 'msg_1',
  type: 'message',
  role: 'assistant',
  model: 'm',
  content: [{ type: 'text', text: 'ok' }],
  stop_reason: 'end_turn',
  usage: { input_tokens: 3, output_tokens: 2 },
};
const BEDROCK_OK = {
  output: { message: { role: 'assistant', content: [{ text: 'ok' }] } },
  stopReason: 'end_turn',
  usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 },
};
const GEMINI_OK = {
  candidates: [{ content: { parts: [{ text: 'ok' }], role: 'model' }, finishReason: 'STOP' }],
  usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2, totalTokenCount: 5 },
};

function clearRoutingEnv() {
  for (const k of [
    'LLM_PROVIDER',
    'ANTHROPIC_API_KEY',
    'BEDROCK_REGION',
    'AWS_ACCESS_KEY_ID',
    'AWS_SECRET_ACCESS_KEY',
    'AWS_SESSION_TOKEN',
    'AWS_BEARER_TOKEN_BEDROCK',
    'GOOGLE_VERTEX_PROJECT',
    'GOOGLE_VERTEX_LOCATION',
    'GEMINI_VERTEX_API_KEY',
    'GEMINI_API_KEY_NEW',
    'GEMINI_API_KEY',
    'GOOGLE_VERTEX_API_KEY',
  ]) {
    vi.stubEnv(k, '');
  }
}

describe('mastra provider factory (condition 2)', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('Claude direct: ANTHROPIC_API_KEY -> api.anthropic.com /v1/messages with x-api-key', async () => {
    clearRoutingEnv();
    vi.stubEnv('LLM_PROVIDER', 'direct');
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-fake');
    const { fetch, calls } = capturingFetch(ANTHROPIC_OK);
    const model = createLanguageModel({
      family: 'claude',
      model: 'claude-sonnet-4-5-20250929',
      op: 't',
      fetch,
    });
    expect(resolveTransport({ family: 'claude' })).toBe('anthropic');
    await model.doGenerate({ prompt: PROMPT });
    expect(calls[0]?.url).toBe('https://api.anthropic.com/v1/messages');
    expect(calls[0]?.headers['x-api-key']).toBe('sk-ant-fake');
    expect(calls[0]?.body['model']).toBe('claude-sonnet-4-5-20250929');
  });

  it('Claude via Bedrock: LLM_PROVIDER=bedrock, BEDROCK_REGION, eu. model id, SigV4 auth', async () => {
    clearRoutingEnv();
    vi.stubEnv('LLM_PROVIDER', 'bedrock');
    vi.stubEnv('BEDROCK_REGION', 'eu-central-1');
    vi.stubEnv('AWS_ACCESS_KEY_ID', 'AKIAFAKEFAKEFAKEFAKE');
    vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'fakesecretfakesecretfakesecretfakesecret');
    const { fetch, calls } = capturingFetch(BEDROCK_OK);
    const model = createLanguageModel({
      family: 'claude',
      model: 'claude-sonnet-4-5-20250929',
      op: 't',
      fetch,
    });
    expect(resolveTransport({ family: 'claude' })).toBe('bedrock');
    await model.doGenerate({ prompt: PROMPT });
    const url = calls[0]?.url ?? '';
    expect(url.startsWith('https://bedrock-runtime.eu-central-1.amazonaws.com/model/')).toBe(true);
    expect(decodeURIComponent(url)).toContain('eu.anthropic.claude-sonnet-4-5-20250929-v1:0');
    expect(url.endsWith('/converse')).toBe(true);
    expect(calls[0]?.headers['authorization']).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIAFAKE/);
  });

  it('Gemini direct: GEMINI_API_KEY_NEW -> generativelanguage with x-goog-api-key', async () => {
    clearRoutingEnv();
    vi.stubEnv('GEMINI_API_KEY_NEW', 'gem-fake');
    const { fetch, calls } = capturingFetch(GEMINI_OK);
    const model = createLanguageModel({
      family: 'gemini',
      model: 'gemini-3.5-flash',
      op: 't',
      fetch,
    });
    expect(resolveTransport({ family: 'gemini' })).toBe('gemini-direct');
    await model.doGenerate({ prompt: PROMPT });
    expect(calls[0]?.url).toContain('generativelanguage.googleapis.com');
    expect(calls[0]?.url).toContain('gemini-3.5-flash:generateContent');
    expect(calls[0]?.headers['x-goog-api-key']).toBe('gem-fake');
  });

  it('Gemini Vertex Express: GEMINI_VERTEX_API_KEY -> aiplatform with x-goog-api-key', async () => {
    clearRoutingEnv();
    vi.stubEnv('GEMINI_VERTEX_API_KEY', 'AQ.fake');
    const { fetch, calls } = capturingFetch(GEMINI_OK);
    const model = createLanguageModel({
      family: 'gemini',
      model: 'gemini-3.5-flash',
      op: 't',
      fetch,
    });
    expect(resolveTransport({ family: 'gemini' })).toBe('gemini-vertex-express');
    await model.doGenerate({ prompt: PROMPT });
    expect(calls[0]?.url).toContain('aiplatform.googleapis.com');
    expect(calls[0]?.url).toContain('gemini-3.5-flash:generateContent');
    expect(calls[0]?.headers['x-goog-api-key']).toBe('AQ.fake');
  });

  it('Gemini vertex-sa: GOOGLE_VERTEX_PROJECT wins precedence (wiring only, ADC token fetch not interceptable)', () => {
    clearRoutingEnv();
    vi.stubEnv('GOOGLE_VERTEX_PROJECT', 'my-proj');
    vi.stubEnv('GOOGLE_VERTEX_LOCATION', 'europe-west4');
    vi.stubEnv('GEMINI_VERTEX_API_KEY', 'AQ.ignored');
    vi.stubEnv('GEMINI_API_KEY_NEW', 'ignored');
    expect(resolveTransport({ family: 'gemini' })).toBe('gemini-vertex');
    const model = createLanguageModel({ family: 'gemini', model: 'gemini-3.1-pro', op: 't' });
    expect(model.modelId).toBe('gemini-3.1-pro');
    expect(model.provider).toContain('vertex');
  });

  it('fails fast with a clear message when credentials are missing', () => {
    clearRoutingEnv();
    expect(() => createLanguageModel({ family: 'claude', model: 'x', op: 't' })).toThrow(
      /ANTHROPIC_API_KEY/,
    );
    expect(() => createLanguageModel({ family: 'gemini', model: 'x', op: 't' })).toThrow(
      /GEMINI_API_KEY_NEW/,
    );
  });
});

describe('bedrockRegion parity with the existing provider', () => {
  afterEach(() => {
    delete process.env['BEDROCK_REGION'];
  });
  it('defaults when unset, trims, and keeps a blank value blank (`??`, as anthropic-provider.ts)', () => {
    delete process.env['BEDROCK_REGION'];
    expect(bedrockRegion()).toBe('eu-central-1');
    process.env['BEDROCK_REGION'] = ' eu-west-1 ';
    expect(bedrockRegion()).toBe('eu-west-1');
    process.env['BEDROCK_REGION'] = '  ';
    expect(bedrockRegion()).toBe('');
  });
});
