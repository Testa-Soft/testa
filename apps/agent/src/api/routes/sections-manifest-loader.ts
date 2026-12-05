/**
 * Shared manifest loader for the sections API routes.
 *
 * Both the GET list/lookup endpoint and the POST semantic-search endpoint
 * need to resolve a runId to a fully-validated `FunnelCrawlOutput` on disk.
 * The read path has two stacked path-traversal guards and a final Zod
 * schema validation so a corrupted manifest can never leak unexpected
 * fields into a response.
 *
 * Callers should still validate the runId with `assertSafeRunId` *before*
 * calling this helper — the loader's internal guard is defense in depth
 * against any future regression in `assertSafeRunId`.
 */

import { promises as fs } from "node:fs";
import path from "node:path";
import { SCREENSHOT_ROOT } from "../../workflows/funnel-crawl/storage/screenshot-store.js";
import {
  FunnelCrawlOutputSchema,
  type FunnelCrawlOutput,
} from "../../workflows/funnel-crawl/schemas.js";

export interface LoadedManifest {
  readonly manifest: FunnelCrawlOutput;
}

/**
 * Resolve `{SCREENSHOT_ROOT}/{runId}/manifest.json`, read it, parse it,
 * validate it against `FunnelCrawlOutputSchema`, and return the manifest.
 *
 * Returns `null` on any of:
 *   - runRoot escapes SCREENSHOT_ROOT (path traversal attempt)
 *   - manifest.json missing
 *   - manifest.json invalid JSON
 *   - manifest.json fails schema validation
 */
export async function loadManifest(
  runId: string,
): Promise<LoadedManifest | null> {
  const runRoot = path.resolve(SCREENSHOT_ROOT, runId);

  // Secondary traversal guard on the resolved path — defense in depth
  // against any future change to `assertSafeRunId`.
  const rootWithSep = SCREENSHOT_ROOT.endsWith(path.sep)
    ? SCREENSHOT_ROOT
    : SCREENSHOT_ROOT + path.sep;
  if (!runRoot.startsWith(rootWithSep)) {
    return null;
  }

  const manifestPath = path.join(runRoot, "manifest.json");
  let raw: string;
  try {
    raw = await fs.readFile(manifestPath, "utf8");
  } catch {
    return null;
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch {
    return null;
  }

  const result = FunnelCrawlOutputSchema.safeParse(parsedJson);
  if (!result.success) {
    return null;
  }
  return { manifest: result.data };
}
