import { z } from "zod";
import type { WorkflowStep } from "../../../core/types.js";
import { StepError } from "../../../core/errors.js";
import { writeManifest } from "../storage/manifest-writer.js";
import {
  ClassifyStepOutputSchema,
  FunnelCrawlOutputSchema,
  type ClassifyStepOutput,
  type FunnelCrawlOutput,
} from "../schemas.js";

/**
 * Write the crawl manifest to disk and produce the final workflow output
 * with the manifest URL embedded. Depends on `classify-sections`, which
 * turns raw crawl records into semantically slugged ones and builds the
 * `sectionIndex` that this step persists into the manifest.
 */
export const writeManifestStep: WorkflowStep<
  Record<string, unknown>,
  FunnelCrawlOutput
> = {
  id: "write-manifest",
  name: "Write Manifest",
  description:
    "Serializes manifest.json for the run and returns the final output with API URLs",
  dependencies: ["classify-sections"],
  inputSchema: z.record(z.string(), z.unknown()),
  outputSchema: FunnelCrawlOutputSchema,

  async execute(_input, context) {
    const classified =
      context.getStepOutput<ClassifyStepOutput>("classify-sections");
    if (!classified) {
      throw new StepError(
        "write-manifest",
        "classify-sections step produced no output",
      );
    }

    // Defensive re-validation — the engine already validated, but we
    // want a clear error if the shape drifts.
    const parsed = ClassifyStepOutputSchema.safeParse(classified);
    if (!parsed.success) {
      throw new StepError(
        "write-manifest",
        `classify-sections output did not match schema: ${parsed.error.message}`,
      );
    }

    try {
      return await writeManifest(parsed.data);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new StepError(
        "write-manifest",
        `Failed to write manifest: ${msg}`,
        err instanceof Error ? err : undefined,
      );
    }
  },
};
