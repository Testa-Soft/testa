import { z } from "zod";
import type { WorkflowStep } from "../../../core/types.js";
import {
  GenerateStepOutputSchema,
  VariationOutputSchema,
  type GenerateStepOutput,
  type VariationOutput,
} from "../schemas.js";
import { VariationStore } from "../storage/variation-store.js";

/**
 * Step 2: Persist generated variations to disk and write manifest.json.
 *
 * Reads the output of `generate-variations`, writes:
 * - source.jpg (copy of the input image)
 * - 001-{slug}.png, 002-{slug}.png, ... (generated variations)
 * - manifest.json (run metadata + variation index)
 *
 * Produces the final `VariationOutput` with API URLs.
 */
export const writeResultsStep: WorkflowStep<
  GenerateStepOutput,
  VariationOutput
> = {
  id: "write-results",
  name: "Write Results",
  description: "Persists variations to disk and writes manifest.json",
  dependencies: ["generate-variations"],
  inputSchema: GenerateStepOutputSchema as z.ZodType<GenerateStepOutput>,
  outputSchema: VariationOutputSchema,

  async execute(_input, context) {
    const genOutput =
      context.getStepOutput<GenerateStepOutput>("generate-variations");
    if (!genOutput) {
      throw new Error(
        "Missing output from generate-variations step",
      );
    }

    const store = new VariationStore(genOutput.runId);
    await store.init();

    // Write source image
    const sourceExt = genOutput.mimeType === "image/png" ? ".png" : ".jpg";
    const sourceBuffer = Buffer.from(genOutput.sourceImageBase64, "base64");
    const sourceRef = await store.writeSource(sourceBuffer, sourceExt);

    // Write each variation
    const variationRefs = await Promise.all(
      genOutput.variations.map(async (v, i) => {
        const buffer = Buffer.from(v.imageBase64, "base64");
        const ref = await store.writeVariation(i + 1, v.hypothesis, buffer);
        return {
          hypothesis: v.hypothesis,
          url: ref.apiPath,
          sizeBytes: ref.sizeBytes,
        };
      }),
    );

    // Write manifest
    const manifest = {
      runId: genOutput.runId,
      createdAt: new Date().toISOString(),
      sourceUrl: sourceRef.apiPath,
      mimeType: genOutput.mimeType,
      variations: variationRefs,
      count: variationRefs.length,
    };
    const manifestRef = await store.writeManifest(manifest);

    return {
      runId: genOutput.runId,
      manifestUrl: manifestRef.apiPath,
      sourceUrl: sourceRef.apiPath,
      variations: variationRefs,
      count: variationRefs.length,
    };
  },
};
