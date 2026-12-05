import { promises as fs } from "node:fs";
import path from "node:path";
import {
  assertSafeRunId,
  labelToSlug,
  seqSlug,
  nameToSlug,
} from "../../funnel-crawl/storage/slug.js";

/**
 * Absolute filesystem root for variation outputs.
 * Env: VARIATION_ROOT (default: ./storage/variations)
 */
export const VARIATION_ROOT = path.resolve(
  process.env["VARIATION_ROOT"] ?? "./storage/variations",
);

/**
 * URL prefix under which variations are served by the Hono API.
 * Must match the mount point of the `variationRoutes` router.
 */
export const VARIATION_URL_PREFIX = "/variations";

export interface VariationRef {
  readonly absolutePath: string;
  readonly relativePath: string;
  readonly apiPath: string;
  readonly sizeBytes: number;
}

/**
 * Resolve a human-readable name into a unique runId under VARIATION_ROOT.
 * Falls back to the provided fallbackId (UUID) when no name is given.
 */
export async function resolveVariationRunId(options: {
  readonly name?: string;
  readonly runId?: string;
  readonly fallbackId: string;
}): Promise<string> {
  if (options.runId) return options.runId;
  if (!options.name) return options.fallbackId;

  const base = nameToSlug(options.name);
  const baseDir = path.join(VARIATION_ROOT, base);
  if (!(await dirExists(baseDir))) return base;

  for (let n = 2; n <= 999; n++) {
    const candidate = `${base}-${n}`;
    const candidateDir = path.join(VARIATION_ROOT, candidate);
    if (!(await dirExists(candidateDir))) return candidate;
  }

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

/**
 * VariationStore writes variation images to `storage/variations/{runId}/...`
 * and returns disk path + API URL for each write.
 *
 * Layout:
 *   {root}/{runId}/manifest.json
 *   {root}/{runId}/source.jpg
 *   {root}/{runId}/001-{hypothesis-slug}.png
 *   {root}/{runId}/002-{hypothesis-slug}.png
 */
export class VariationStore {
  readonly runId: string;
  readonly runRoot: string;

  constructor(runId: string) {
    assertSafeRunId(runId);
    this.runId = runId;
    this.runRoot = path.join(VARIATION_ROOT, runId);
  }

  async init(): Promise<void> {
    await fs.mkdir(this.runRoot, { recursive: true });
  }

  async writeSource(buffer: Buffer, ext = ".jpg"): Promise<VariationRef> {
    return this.writeFile(`source${ext}`, buffer);
  }

  async writeVariation(
    seq: number,
    hypothesis: string,
    buffer: Buffer,
  ): Promise<VariationRef> {
    const slug = labelToSlug(hypothesis);
    const filename = `${seqSlug(seq, slug)}.png`;
    return this.writeFile(filename, buffer);
  }

  async writeManifest(json: unknown): Promise<VariationRef> {
    const buffer = Buffer.from(JSON.stringify(json, null, 2), "utf8");
    return this.writeFile("manifest.json", buffer);
  }

  private async writeFile(
    relativePath: string,
    buffer: Buffer,
  ): Promise<VariationRef> {
    const absolutePath = path.join(this.runRoot, relativePath);
    await fs.mkdir(path.dirname(absolutePath), { recursive: true });
    await fs.writeFile(absolutePath, buffer);

    const posixRel = relativePath.split(path.sep).join("/");
    const apiPath = `${VARIATION_URL_PREFIX}/${this.runId}/${posixRel}`;

    return {
      absolutePath,
      relativePath: posixRel,
      apiPath,
      sizeBytes: buffer.byteLength,
    };
  }
}
