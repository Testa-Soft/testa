import { promises as fs } from "node:fs";
import path from "node:path";
import { assertSafeRunId, nameToSlug, seqSlug } from "./slug.js";

/**
 * Absolute filesystem root under which all runs are written.
 * Env: SCREENSHOT_ROOT (default: ./storage/screenshots)
 */
export const SCREENSHOT_ROOT = path.resolve(
  process.env["SCREENSHOT_ROOT"] ?? "./storage/screenshots",
);

/**
 * URL prefix under which screenshots are served by the Hono API.
 * Must match the mount point of the `screenshotRoutes` router.
 */
export const SCREENSHOT_URL_PREFIX = "/screenshots";

export interface ScreenshotRef {
  /** Absolute path on disk. */
  readonly absolutePath: string;
  /** Path relative to SCREENSHOT_ROOT — stable across machines. */
  readonly relativePath: string;
  /** Full API URL (starting with `/screenshots/`) — what the test-gen app consumes. */
  readonly apiPath: string;
  /** Size of the JPEG in bytes. */
  readonly sizeBytes: number;
}

/**
 * ScreenshotStore writes JPEGs to `storage/screenshots/{runId}/...`
 * and returns the disk path + API URL for each write.
 *
 * Layout:
 *   {root}/{runId}/manifest.json
 *   {root}/{runId}/pages/{pageSeq}-{pageSlug}/full.jpg
 *   {root}/{runId}/pages/{pageSeq}-{pageSlug}/sections/{secSeq}-{secSlug}.jpg
 */
/**
 * Resolve a human-readable crawl name into a unique runId.
 *
 * Slugifies the name (e.g. "Bioma Health" → "bioma-health"), then checks
 * the screenshot root for collisions. If "bioma-health" already exists,
 * tries "bioma-health-2", "bioma-health-3", etc.
 *
 * Falls back to UUID if no name is provided.
 */
export async function resolveRunId(options: {
  readonly name?: string;
  readonly runId?: string;
  readonly fallbackId: string;
}): Promise<string> {
  // Explicit runId takes priority
  if (options.runId) return options.runId;

  // No name → use fallback (UUID)
  if (!options.name) return options.fallbackId;

  const base = nameToSlug(options.name);

  // Check if base slug is available
  const baseDir = path.join(SCREENSHOT_ROOT, base);
  if (!(await dirExists(baseDir))) return base;

  // Collision — find next available suffix
  for (let n = 2; n <= 999; n++) {
    const candidate = `${base}-${n}`;
    const candidateDir = path.join(SCREENSHOT_ROOT, candidate);
    if (!(await dirExists(candidateDir))) return candidate;
  }

  // Extreme edge case — fall back to name + short UUID suffix
  return `${base}-${options.fallbackId.slice(0, 8)}`;
}

async function dirExists(dirPath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(dirPath);
    return stat.isDirectory();
  } catch {
    return false;
  }
}

export class ScreenshotStore {
  readonly runId: string;
  readonly runRoot: string;

  constructor(runId: string) {
    assertSafeRunId(runId);
    this.runId = runId;
    this.runRoot = path.join(SCREENSHOT_ROOT, runId);
  }

  async init(): Promise<void> {
    await fs.mkdir(this.runRoot, { recursive: true });
  }

  async writeFullPage(
    pageSeq: number,
    pageSlug: string,
    buffer: Buffer,
  ): Promise<ScreenshotRef> {
    const pageDir = seqSlug(pageSeq, pageSlug);
    const relativePath = path.join("pages", pageDir, "full.jpg");
    return this.writeFile(relativePath, buffer);
  }

  /**
   * Write a post-interaction screenshot captured after the user made a
   * selection (e.g. quiz answer clicked) that activated a previously-greyed CTA.
   * Stored as `pages/{seq}-{slug}/full-active.jpg` alongside `full.jpg`.
   */
  async writeActiveState(
    pageSeq: number,
    pageSlug: string,
    buffer: Buffer,
  ): Promise<ScreenshotRef> {
    const pageDir = seqSlug(pageSeq, pageSlug);
    const relativePath = path.join("pages", pageDir, "full-active.jpg");
    return this.writeFile(relativePath, buffer);
  }

  async writeSection(
    pageSeq: number,
    pageSlug: string,
    sectionSeq: number,
    sectionSlug: string,
    buffer: Buffer,
  ): Promise<ScreenshotRef> {
    const pageDir = seqSlug(pageSeq, pageSlug);
    const sectionFile = `${seqSlug(sectionSeq, sectionSlug)}.jpg`;
    const relativePath = path.join(
      "pages",
      pageDir,
      "sections",
      sectionFile,
    );
    return this.writeFile(relativePath, buffer);
  }

  async writeManifest(json: unknown): Promise<ScreenshotRef> {
    const relativePath = "manifest.json";
    const buffer = Buffer.from(JSON.stringify(json, null, 2), "utf8");
    return this.writeFile(relativePath, buffer);
  }

  async writeTranscript(json: unknown): Promise<ScreenshotRef> {
    const relativePath = "transcript.json";
    const buffer = Buffer.from(JSON.stringify(json, null, 2), "utf8");
    return this.writeFile(relativePath, buffer);
  }

  private async writeFile(
    relativePath: string,
    buffer: Buffer,
  ): Promise<ScreenshotRef> {
    const absolutePath = path.join(this.runRoot, relativePath);
    await fs.mkdir(path.dirname(absolutePath), { recursive: true });
    await fs.writeFile(absolutePath, buffer);

    // apiPath uses POSIX separators regardless of host OS
    const posixRel = relativePath.split(path.sep).join("/");
    const apiPath = `${SCREENSHOT_URL_PREFIX}/${this.runId}/${posixRel}`;

    return {
      absolutePath,
      relativePath: posixRel,
      apiPath,
      sizeBytes: buffer.byteLength,
    };
  }
}
