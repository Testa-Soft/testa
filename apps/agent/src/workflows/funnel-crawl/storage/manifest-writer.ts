import type { ClassifyStepOutput, FunnelCrawlOutput } from "../schemas.js";
import { ScreenshotStore } from "./screenshot-store.js";

/**
 * Write the crawl manifest to disk and produce the final workflow output.
 *
 * The manifest is written to `{runRoot}/manifest.json` and is served by
 * the Hono `/screenshots/*` static route, so downstream consumers can
 * fetch the full catalog (including per-section screenshot URLs, the
 * semantic `sectionIndex`, and classification stats) at a single stable
 * URL.
 */
export async function writeManifest(
  input: ClassifyStepOutput,
): Promise<FunnelCrawlOutput> {
  const store = new ScreenshotStore(input.runId);
  await store.init();

  const sectionCount = input.pages.reduce((n, p) => n + p.sections.length, 0);

  const manifest: FunnelCrawlOutput = {
    runId: input.runId,
    startUrl: input.startUrl,
    manifestUrl: "",
    manifestAbsolutePath: "",
    pageCount: input.pages.length,
    sectionCount,
    pages: input.pages,
    sectionIndex: input.sectionIndex,
    classificationStats: input.classificationStats,
    durationMs: input.durationMs,
  };

  // Write once to get the URL, then embed the URL and rewrite.
  const first = await store.writeManifest(manifest);
  const final: FunnelCrawlOutput = {
    ...manifest,
    manifestUrl: first.apiPath,
    manifestAbsolutePath: first.absolutePath,
  };
  await store.writeManifest(final);

  return final;
}
