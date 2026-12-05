/**
 * Screenshot loader — reads funnel-crawl manifest and screenshots from disk.
 *
 * Bridges the crawler output (on-disk JPEGs + manifest.json) to the CRO
 * analysis pipeline (Gemini ImagePart[]) without transferring images over HTTP.
 */

import { promises as fs, existsSync } from "node:fs";
import path from "node:path";
import { SCREENSHOT_ROOT } from "../../workflows/funnel-crawl/storage/screenshot-store.js";
import {
  FunnelCrawlOutputSchema,
  type FunnelCrawlOutput,
  type PageRecord,
} from "../../workflows/funnel-crawl/schemas.js";
import { compressForAnalysis } from "./image-compress.js";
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

/**
 * Re-derive a section screenshot's on-disk path in the CURRENT environment.
 *
 * The section index persists `screenshotAbsolutePath` baked at crawl time —
 * e.g. a host path `/Users/…/storage/screenshots/…` that does not exist inside
 * the container (where the same file lives at `/app/storage/screenshots/…`).
 * Trusting it caused every section-match image load to ENOENT after a crawl
 * ran on the host but the roadmap ran in Docker.
 *
 * `screenshotPath` is stable across machines: it is relative to the run root
 * (`pages/…`, per {@link ScreenshotRef.relativePath}). Re-rooting it under the
 * live `SCREENSHOT_ROOT/{runId}` survives host↔container and machine moves. The
 * entry's own `runId` is often empty (set at index-build time), so the caller
 * passes the crawl's runId; we fall back to the entry's when omitted. An
 * already-API-path (`/screenshots/{runId}/pages/…`) is normalized too. The
 * stored absolute path is used only when the re-rooted file is absent.
 */
export function resolveSectionDiskPath(
  entry: {
    readonly screenshotPath: string;
    readonly screenshotAbsolutePath: string;
    readonly runId?: string;
  },
  runId?: string,
): string {
  const effectiveRunId = (runId ?? entry.runId ?? "").trim();
  const raw = entry.screenshotPath ?? "";

  // Normalize to a path relative to the run root.
  let rel = raw;
  const apiMatch = raw.match(/^\/+screenshots\/+[^/]+\/+(.*)$/); // /screenshots/{runId}/pages/…
  if (apiMatch) {
    rel = apiMatch[1]!;
  }

  if (rel !== "" && !path.isAbsolute(rel)) {
    const rerooted = path.resolve(SCREENSHOT_ROOT, effectiveRunId, rel);
    if (existsSync(rerooted)) return rerooted;
  }
  return entry.screenshotAbsolutePath;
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

/**
 * Section-role priority for synthesis-time selection. Lower index = higher
 * priority. Roles outside this list rank last. Source: classifier output
 * (`SectionRecord.sectionRole`). The ordering reflects which surfaces tend
 * to carry the most CRO signal — pricing/cta/hero first, footer/nav last.
 */
const SECTION_ROLE_PRIORITY: readonly string[] = [
  "hero",
  "cta",
  "cta_banner",
  "pricing",
  "offer",
  "bundle",
  "upsell",
  "checkout",
  "cart",
  "form",
  "social_proof",
  "testimonials",
  "reviews",
  "features",
  "value_prop",
  "comparison",
  "faq",
  "gallery",
  "content",
  "footer",
  "header",
  "nav",
];

const ROLE_TO_RANK: ReadonlyMap<string, number> = new Map(
  SECTION_ROLE_PRIORITY.map((role, idx) => [role, idx] as const),
);

export interface SynthesisImagesOptions {
  /** Total image cap across full-pages + sections. Anthropic practical max ~20. */
  readonly maxImages?: number;
  /** Max section screenshots per page (full-page is always included separately). */
  readonly sectionsPerPage?: number;
}

const DEFAULT_MAX_IMAGES = 18;
const DEFAULT_SECTIONS_PER_PAGE = 3;

/**
 * Load a curated set of screenshots (full-pages + ranked sections) for a
 * multimodal LLM call. Returns compressed JPEGs ready to send to Anthropic.
 *
 * The synth + decision-tree calls call this so Sonnet sees the actual pages
 * instead of Haiku's text summary — that pixel context was the load-bearing
 * difference between the current pipeline and the old Gemini POC.
 *
 * Per-image failures are logged and skipped rather than throwing, so one
 * missing JPEG never breaks the whole audit.
 */
export async function loadImagePartsForSynthesis(
  manifest: FunnelCrawlOutput,
  options: SynthesisImagesOptions = {},
): Promise<readonly ImagePart[]> {
  const maxImages = options.maxImages ?? DEFAULT_MAX_IMAGES;
  const sectionsPerPage = options.sectionsPerPage ?? DEFAULT_SECTIONS_PER_PAGE;
  if (maxImages <= 0 || manifest.pages.length === 0) return [];

  const paths = selectScreenshotPaths(manifest.pages, {
    maxImages,
    sectionsPerPage,
  });
  console.log(
    `[CRO:screenshot-loader] selectScreenshotPaths picked ${paths.length} of ` +
      `${manifest.pages.length} pages × (1 full + ${sectionsPerPage} sections) [cap=${maxImages}]`,
  );

  const start = Date.now();
  const out: ImagePart[] = [];
  for (const absPath of paths) {
    try {
      const raw = await fs.readFile(absPath);
      const compressed = await compressForAnalysis(raw);
      out.push({
        inlineData: {
          mimeType: "image/jpeg",
          data: compressed.toString("base64"),
        },
      });
    } catch (err) {
      console.warn(
        `[CRO:screenshot-loader] skip ${absPath}: ` +
          `${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  const totalKB = out.reduce((sum, p) => sum + p.inlineData.data.length, 0) / 1024;
  console.log(
    `[CRO:screenshot-loader] loaded ${out.length} compressed images ` +
      `(${totalKB.toFixed(0)}KB base64) in ${Date.now() - start}ms`,
  );

  return out;
}

/**
 * Convenience wrapper: read manifest.json for a runId, then return the
 * curated screenshot ImagePart[] for multimodal synthesis / roadmap calls.
 * Returns an empty array when the manifest is missing — callers proceed
 * text-only rather than crashing the pipeline.
 */
export async function loadImagePartsForRunId(
  runId: string,
  options: SynthesisImagesOptions = {},
): Promise<readonly ImagePart[]> {
  const manifestPath = path.join(SCREENSHOT_ROOT, runId, "manifest.json");
  let raw: string;
  try {
    raw = await fs.readFile(manifestPath, "utf8");
  } catch {
    console.log(
      `[CRO:screenshot-loader] loadImagePartsForRunId: manifest not found for runId=${runId}`,
    );
    return [];
  }
  const manifest = FunnelCrawlOutputSchema.parse(JSON.parse(raw));
  return loadImagePartsForSynthesis(manifest, options);
}

/**
 * Pure path selector — testable in isolation. Picks absolute screenshot
 * paths from a manifest's page records in priority order. No IO.
 *
 * Strategy:
 *  1. Include every full-page screenshot first (funnel-level context).
 *  2. Round-robin section screenshots across pages, taking each page's
 *     highest-ranked section role first, so every page gets one section
 *     before any page gets two.
 *  3. Stop once the total cap is hit.
 */
export function selectScreenshotPaths(
  pages: readonly PageRecord[],
  options: { readonly maxImages: number; readonly sectionsPerPage: number },
): readonly string[] {
  if (pages.length === 0 || options.maxImages <= 0) return [];

  const fullPagePaths: string[] = [];
  const sectionsByPage = new Map<number, { path: string; rank: number }[]>();

  for (const [pageIdx, page] of pages.entries()) {
    if (page.fullPageScreenshotAbsolutePath) {
      fullPagePaths.push(page.fullPageScreenshotAbsolutePath);
    }
    // Include the post-interaction active-state screenshot immediately after
    // the pre-selection full-page screenshot for the same page. The analysis
    // system prompt explains that consecutive pairs represent the same page
    // in two states: CTA greyed (awaiting input) then CTA active (after selection).
    if (page.activeStateScreenshotAbsolutePath) {
      fullPagePaths.push(page.activeStateScreenshotAbsolutePath);
    }
    const ranked = (page.sections ?? [])
      .map((s) => ({
        path: s.screenshotAbsolutePath,
        rank: ROLE_TO_RANK.get(s.sectionRole ?? s.role ?? "") ?? 999,
      }))
      .filter((s) => Boolean(s.path))
      .sort((a, b) => a.rank - b.rank)
      .slice(0, options.sectionsPerPage);
    if (ranked.length > 0) sectionsByPage.set(pageIdx, ranked);
  }

  const out: string[] = [];
  const remaining = () => options.maxImages - out.length;

  for (const p of fullPagePaths) {
    if (remaining() <= 0) break;
    out.push(p);
  }
  if (remaining() <= 0) return out;

  while (remaining() > 0) {
    let appendedThisPass = false;
    for (const arr of sectionsByPage.values()) {
      if (remaining() <= 0) break;
      const next = arr.shift();
      if (next) {
        out.push(next.path);
        appendedThisPass = true;
      }
    }
    if (!appendedThisPass) break;
  }

  return out;
}
