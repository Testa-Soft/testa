/**
 * Gemini client factory — kept after the Gemini exit only because the
 * variation-generator still uses it for image generation (Imagen / Nano
 * Banana), plus the CRO_PROVIDER=gemini analytical override.
 *
 * Tri-mode:
 *   - "vertex-sa" routes through full Vertex AI using a service account /
 *     ADC (`{ vertexai: true, project, location }`). This is the only mode
 *     that reaches the COMPLETE Model Garden (e.g. gemini-3.1-pro) and lets
 *     you pin a region. Auth comes from `GOOGLE_APPLICATION_CREDENTIALS`
 *     (a key file) or ADC. Selected when `GOOGLE_VERTEX_PROJECT` is set.
 *   - "vertex" routes through Vertex AI Express Mode using
 *     `GEMINI_VERTEX_API_KEY` (an `AQ.…` API key). Isolated per-project
 *     quota, but a CURATED model catalog and no region control — API key
 *     and project/location are mutually exclusive in the SDK.
 *   - "direct" routes through the public Gemini API using
 *     `GEMINI_API_KEY_NEW`. Migration-reversible fallback.
 *
 * Default precedence: vertex-sa (if GOOGLE_VERTEX_PROJECT set) → vertex
 * (if Express key set) → direct. Pass `mode` explicitly to override.
 */

import { existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { GoogleGenAI } from '@google/genai';

export type GeminiMode = 'direct' | 'vertex' | 'vertex-sa';

export interface GeminiClientOptions {
  readonly mode?: GeminiMode;
  /** Overrides env-var lookup. Mode-appropriate (Vertex Express vs direct). */
  readonly apiKey?: string;
}

const DEFAULT_VERTEX_LOCATION = 'us-central1';

let materialized = false;

/**
 * Fly / container convenience: when the SA key is provided as a base64
 * blob in `GOOGLE_VERTEX_SA_JSON` (a Fly secret) rather than a mounted
 * file, decode it to a temp file once and point
 * `GOOGLE_APPLICATION_CREDENTIALS` at it. Idempotent and a no-op when a
 * credentials file is already configured. Keeps the JSON out of the image.
 */
export function materializeVertexServiceAccount(): void {
  if (materialized) return;
  materialized = true;

  const existing = process.env['GOOGLE_APPLICATION_CREDENTIALS']?.trim();
  if (existing && existsSync(existing)) return;

  const b64 = process.env['GOOGLE_VERTEX_SA_JSON']?.trim();
  if (!b64) return;

  try {
    const json = Buffer.from(b64, 'base64').toString('utf8');
    const path = join(tmpdir(), 'vertex-sa.json');
    writeFileSync(path, json, { mode: 0o600 });
    process.env['GOOGLE_APPLICATION_CREDENTIALS'] = path;
  } catch (err) {
    throw new Error(
      `Failed to materialize GOOGLE_VERTEX_SA_JSON to a key file: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
}

export function resolveMode(opts: GeminiClientOptions = {}): GeminiMode {
  if (opts.mode) return opts.mode;
  if (process.env['GOOGLE_VERTEX_PROJECT']?.trim()) return 'vertex-sa';
  if (process.env['GEMINI_VERTEX_API_KEY']?.trim()) return 'vertex';
  return 'direct';
}

/**
 * Returns true when at least one Gemini-capable credential is present in
 * env. Use this as the gate for whether to wire up the variation
 * generator at all — `createGeminiClient()` itself throws when no mode has
 * credentials, which would crash startup.
 */
export function isGeminiConfigured(): boolean {
  return Boolean(
    process.env['GOOGLE_VERTEX_PROJECT']?.trim() ||
      process.env['GEMINI_VERTEX_API_KEY']?.trim() ||
      process.env['GEMINI_API_KEY_NEW']?.trim() ||
      process.env['GEMINI_API_KEY']?.trim(),
  );
}

export function createGeminiClient(opts: GeminiClientOptions = {}): GoogleGenAI {
  const mode = resolveMode(opts);

  if (mode === 'vertex-sa') {
    materializeVertexServiceAccount();
    const project = process.env['GOOGLE_VERTEX_PROJECT']?.trim();
    if (!project) {
      throw new Error(
        'GOOGLE_VERTEX_PROJECT required for vertex-sa mode. Set it (and ' +
          'GOOGLE_APPLICATION_CREDENTIALS or GOOGLE_VERTEX_SA_JSON for auth).',
      );
    }
    const location = process.env['GOOGLE_VERTEX_LOCATION']?.trim() ?? DEFAULT_VERTEX_LOCATION;
    // NOTE: do NOT pass apiKey here — project/location and apiKey are
    // mutually exclusive in the SDK initializer. Auth flows from ADC /
    // GOOGLE_APPLICATION_CREDENTIALS.
    return new GoogleGenAI({ vertexai: true, project, location });
  }

  if (mode === 'vertex') {
    const apiKey = opts.apiKey ?? process.env['GEMINI_VERTEX_API_KEY']?.trim();
    if (!apiKey) {
      throw new Error(
        'GEMINI_VERTEX_API_KEY required for Vertex Express mode. Set the env var or pass opts.apiKey.',
      );
    }
    return new GoogleGenAI({ apiKey, vertexai: true });
  }

  const directKey =
    opts.apiKey ??
    process.env['GEMINI_API_KEY_NEW']?.trim() ??
    process.env['GEMINI_API_KEY']?.trim();
  if (!directKey) {
    throw new Error(
      'GEMINI_API_KEY_NEW required for direct mode. Set the env var or pass opts.apiKey.',
    );
  }
  return new GoogleGenAI({ apiKey: directKey });
}

export type { GoogleGenAI };
