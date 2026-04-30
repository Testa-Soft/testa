/**
 * Variation runner — generates A/B test variation mockups for matched sections.
 *
 * Calls the variation-generator's `generateVariation` directly (no WorkflowEngine
 * wiring needed) and persists results via VariationStore. Errors per-match are
 * caught and logged — variation failure is non-fatal.
 */

import type { GoogleGenAI } from "@google/genai";
import {
  generateVariation,
  DEFAULT_VARIATION_MODEL,
} from "../../workflows/variation-generator/gemini.js";
import {
  VariationStore,
  VARIATION_URL_PREFIX,
} from "../../workflows/variation-generator/storage/variation-store.js";
import {
  labelToSlug,
  seqSlug,
} from "../../workflows/funnel-crawl/storage/slug.js";
import { loadSectionScreenshot } from "./screenshot-loader.js";
import type { SectionMatch } from "./section-matcher.js";
import type { RoadmapVariation } from "./types.js";

/**
 * Pre-compute deterministic variation URLs without generating images.
 *
 * URLs follow the same pattern as `VariationStore.writeVariation()`:
 *   `{VARIATION_URL_PREFIX}/{runId}/{seqSlug(seq, labelToSlug(hypothesis))}.png`
 *
 * This enables returning the roadmap immediately with variation URLs
 * while the actual image generation runs in the background.
 */
export function computeVariationUrls(
  matches: readonly SectionMatch[],
  variationRunId: string,
  appUrl?: string,
): readonly RoadmapVariation[] {
  return matches.map((match, i) => {
    const slug = labelToSlug(match.hypothesis);
    const filename = `${seqSlug(i + 1, slug)}.png`;
    const apiPath = `${VARIATION_URL_PREFIX}/${variationRunId}/${filename}`;
    const finalUrl = appUrl ? `${appUrl}${apiPath}` : apiPath;
    return {
      testSlug: match.testSlug,
      sectionSlug: match.sectionEntry.semanticSlug,
      variationUrl: finalUrl,
      hypothesis: match.hypothesis,
    };
  });
}

/**
 * Generate variation images for each section match and persist them.
 *
 * Returns the successfully generated variations. Failed matches are logged
 * but do not block the rest — the roadmap still returns even if all
 * variation generation fails.
 */
export async function generateVariationsForMatches(
  ai: GoogleGenAI,
  matches: readonly SectionMatch[],
  variationRunId: string,
  appUrl?: string,
  businessContext?: string,
): Promise<readonly RoadmapVariation[]> {
  if (matches.length === 0) {
    console.log(`[CRO:variation-runner] No matches, skipping`);
    return [];
  }

  console.log(
    `[CRO:variation-runner] Starting — runId=${variationRunId}, matches=${matches.length}, appUrl=${appUrl ?? "(none)"}`,
  );

  const store = new VariationStore(variationRunId);
  await store.init();

  // Run all variations in parallel (bounded by Gemini API rate limits naturally)
  const MAX_CONCURRENT_VARIATIONS = 3;
  const results: RoadmapVariation[] = [];

  // Process in batches to avoid overwhelming the API
  for (let batchStart = 0; batchStart < matches.length; batchStart += MAX_CONCURRENT_VARIATIONS) {
    const batch = matches.slice(batchStart, batchStart + MAX_CONCURRENT_VARIATIONS);
    const batchResults = await Promise.all(
      batch.map(async (match, batchIdx) => {
        const i = batchStart + batchIdx;
        const stepStart = Date.now();
        console.log(
          `[CRO:variation-runner] [${i + 1}/${matches.length}] Generating for test="${match.testSlug}", ` +
            `section="${match.sectionEntry.semanticSlug}"`,
        );
        try {
          const imagePart = await loadSectionScreenshot(
            match.sectionEntry.screenshotAbsolutePath,
          );
          console.log(
            `[CRO:variation-runner]   [${i + 1}] Screenshot loaded: ${(imagePart.inlineData.data.length / 1024).toFixed(0)}KB`,
          );

          const genStart = Date.now();
          const result = await generateVariation(
            ai,
            DEFAULT_VARIATION_MODEL,
            imagePart.inlineData.data,
            imagePart.inlineData.mimeType,
            match.hypothesis,
            businessContext,
          );
          console.log(
            `[CRO:variation-runner]   [${i + 1}] Variation generated in ${Date.now() - genStart}ms`,
          );

          const ref = await store.writeVariation(
            i + 1,
            match.hypothesis,
            Buffer.from(result.imageBase64, "base64"),
          );

          const finalUrl = appUrl ? `${appUrl}${ref.apiPath}` : ref.apiPath;
          console.log(`[CRO:variation-runner]   [${i + 1}] Written: ${finalUrl} (${Date.now() - stepStart}ms total)`);

          return {
            testSlug: match.testSlug,
            sectionSlug: match.sectionEntry.semanticSlug,
            variationUrl: finalUrl,
            hypothesis: match.hypothesis,
          } as RoadmapVariation;
        } catch (err) {
          console.error(
            `[CRO:variation-runner]   [${i + 1}] FAILED for test "${match.testSlug}" (${Date.now() - stepStart}ms):`,
            err instanceof Error ? err.message : err,
          );
          return null;
        }
      }),
    );

    for (const r of batchResults) {
      if (r) results.push(r);
    }
  }

  // Write manifest if we generated any variations
  if (results.length > 0) {
    try {
      await store.writeManifest({
        variationRunId,
        generatedAt: new Date().toISOString(),
        variations: results,
      });
      console.log(`[CRO:variation-runner] Manifest written — ${results.length} variations`);
    } catch (err) {
      console.error("[CRO:variation-runner] Failed to write variation manifest:", err);
    }
  }

  console.log(`[CRO:variation-runner] Done — ${results.length}/${matches.length} succeeded`);
  return results;
}
