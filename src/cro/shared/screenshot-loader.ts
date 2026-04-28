/**
 * Screenshot loader — reads funnel-crawl manifest and screenshots from disk.
 *
 * Bridges the crawler output (on-disk JPEGs + manifest.json) to the CRO
 * analysis pipeline (Gemini ImagePart[]) without transferring images over HTTP.
 */

import { promises as fs } from "node:fs";
import path from "node:path";
import { SCREENSHOT_ROOT } from "../../workflows/funnel-crawl/storage/screenshot-store.js";
import {
  FunnelCrawlOutputSchema,
  type FunnelCrawlOutput,
} from "../../workflows/funnel-crawl/schemas.js";
import type { ImagePart } from "./types.js";

/**
 * Load the crawl manifest and full-page screenshots for a given runId.
 * Returns null if the manifest does not exist (invalid or expired runId).
 */
export async function loadCrawlScreenshots(runId: string): Promise<{
  readonly manifest: FunnelCrawlOutput;
  readonly fullPageImageParts: readonly ImagePart[];
} | null> {
  const manifestPath = path.join(SCREENSHOT_ROOT, runId, "manifest.json");
  console.log(`[CRO:screenshot-loader] Reading manifest: ${manifestPath}`);

  let raw: string;
  try {
    raw = await fs.readFile(manifestPath, "utf8");
  } catch {
    console.log(`[CRO:screenshot-loader] Manifest not found for runId=${runId}`);
    return null;
  }

  const parsed = JSON.parse(raw);
  const manifest = FunnelCrawlOutputSchema.parse(parsed);
  console.log(
    `[CRO:screenshot-loader] Manifest loaded: ${manifest.pages.length} pages, ` +
      `${Object.keys(manifest.sectionIndex).length} sections`,
  );

  const loadStart = Date.now();
  const fullPageImageParts = await Promise.all(
    manifest.pages.map((page) =>
      loadImagePart(page.fullPageScreenshotAbsolutePath),
    ),
  );
  const totalKB = fullPageImageParts.reduce(
    (sum, p) => sum + p.inlineData.data.length,
    0,
  ) / 1024;
  console.log(
    `[CRO:screenshot-loader] Loaded ${fullPageImageParts.length} full-page images ` +
      `(${totalKB.toFixed(0)}KB total base64) in ${Date.now() - loadStart}ms`,
  );

  return { manifest, fullPageImageParts };
}

/**
 * Load a single screenshot from an absolute path as a Gemini-ready ImagePart.
 */
export async function loadSectionScreenshot(
  absolutePath: string,
): Promise<ImagePart> {
  return loadImagePart(absolutePath);
}

async function loadImagePart(absolutePath: string): Promise<ImagePart> {
  const buffer = await fs.readFile(absolutePath);
  const ext = path.extname(absolutePath).toLowerCase();
  const mimeType = ext === ".png" ? "image/png" : "image/jpeg";

  return {
    inlineData: {
      mimeType,
      data: buffer.toString("base64"),
    },
  };
}
