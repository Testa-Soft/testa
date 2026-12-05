import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createGeminiClient,
  isGeminiConfigured,
} from "../../../src/cro/shared/gemini.js";

const ENV_VARS = [
  "GEMINI_VERTEX_API_KEY",
  "GEMINI_API_KEY_NEW",
  "GEMINI_API_KEY",
  "GOOGLE_VERTEX_PROJECT",
  "GOOGLE_VERTEX_LOCATION",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_VERTEX_SA_JSON",
] as const;

describe("createGeminiClient — dual-mode factory", () => {
  let original: Record<string, string | undefined>;

  beforeEach(() => {
    original = Object.fromEntries(
      ENV_VARS.map((k) => [k, process.env[k]]),
    );
    for (const k of ENV_VARS) delete process.env[k];
    vi.restoreAllMocks();
  });

  afterEach(() => {
    for (const k of ENV_VARS) {
      if (original[k] === undefined) delete process.env[k];
      else process.env[k] = original[k];
    }
  });

  it("defaults to vertex mode when GEMINI_VERTEX_API_KEY is set", () => {
    process.env["GEMINI_VERTEX_API_KEY"] = "AQ.test-vertex-key";
    const client = createGeminiClient();
    // GoogleGenAI exposes a public `vertexai` boolean reflecting the routing.
    expect(client.vertexai).toBe(true);
  });

  it("defaults to direct mode when only GEMINI_API_KEY_NEW is set", () => {
    process.env["GEMINI_API_KEY_NEW"] = "AIzaSy-test-direct-key";
    const client = createGeminiClient();
    expect(client.vertexai).toBe(false);
  });

  it("explicit mode override wins over env detection", () => {
    process.env["GEMINI_VERTEX_API_KEY"] = "AQ.test-vertex-key";
    process.env["GEMINI_API_KEY_NEW"] = "AIzaSy-test-direct-key";
    const direct = createGeminiClient({ mode: "direct" });
    const vertex = createGeminiClient({ mode: "vertex" });
    expect(direct.vertexai).toBe(false);
    expect(vertex.vertexai).toBe(true);
  });

  it("opts.apiKey overrides env-var lookup", () => {
    process.env["GEMINI_VERTEX_API_KEY"] = "AQ.from-env";
    const client = createGeminiClient({ mode: "vertex", apiKey: "AQ.override" });
    expect(client.vertexai).toBe(true);
  });

  it("throws when no credentials are present in either mode", () => {
    expect(() => createGeminiClient()).toThrow(/required for direct mode/i);
  });

  it("throws in vertex mode without a vertex key", () => {
    process.env["GEMINI_API_KEY_NEW"] = "AIzaSy-direct-only";
    expect(() => createGeminiClient({ mode: "vertex" })).toThrow(
      /required for Vertex Express mode/i,
    );
  });

  it("selects vertex-sa mode when GOOGLE_VERTEX_PROJECT is set", () => {
    process.env["GOOGLE_VERTEX_PROJECT"] = "gen-lang-client-0809147493";
    process.env["GOOGLE_VERTEX_LOCATION"] = "us-central1";
    const client = createGeminiClient();
    expect(client.vertexai).toBe(true);
  });

  it("throws in vertex-sa mode without a project", () => {
    expect(() => createGeminiClient({ mode: "vertex-sa" })).toThrow(
      /GOOGLE_VERTEX_PROJECT required/i,
    );
  });

  it("falls back to GEMINI_API_KEY when GEMINI_API_KEY_NEW is absent", () => {
    process.env["GEMINI_API_KEY"] = "AIzaSy-legacy-key";
    const client = createGeminiClient({ mode: "direct" });
    expect(client.vertexai).toBe(false);
  });
});

describe("isGeminiConfigured", () => {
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

  it("returns false when no Gemini credential is set", () => {
    expect(isGeminiConfigured()).toBe(false);
  });

  it("returns true when only Vertex key is set", () => {
    process.env["GEMINI_VERTEX_API_KEY"] = "AQ.test";
    expect(isGeminiConfigured()).toBe(true);
  });

  it("returns true when only direct key is set", () => {
    process.env["GEMINI_API_KEY_NEW"] = "AIzaSy-test";
    expect(isGeminiConfigured()).toBe(true);
  });
});
