import type { Workflow } from '../../core/types.js';
import { WorkflowBuilder } from '../../core/workflow-builder.js';
import { VariationGeneratorInputSchema } from './schemas.js';
import { generateVariationsStep } from './steps/generate-variations-step.js';
import { writeResultsStep } from './steps/write-results-step.js';

export {
  VariationGeneratorInputSchema,
  VariationOutputSchema,
  GenerateStepOutputSchema,
  type VariationGeneratorInput,
  type VariationOutput,
  type GenerateStepOutput,
  type ScreenshotRef,
} from './schemas.js';

/**
 * Build the "variation-generator" workflow — a two-step linear DAG:
 *   Layer 0: generate-variations  (resolve image + call Gemini in parallel)
 *   Layer 1: write-results        (persist to disk + manifest.json)
 *
 * Input: base64 screenshot (or ref to a funnel-crawl screenshot) + hypotheses.
 * Output: API URLs to the source image, generated variations, and manifest.
 */
export function buildVariationGeneratorWorkflow(): Workflow {
  return new WorkflowBuilder('variation-generator')
    .description(
      "Generates A/B test variation mockups from a website screenshot using Gemini's image model",
    )
    .input(VariationGeneratorInputSchema)
    .step(generateVariationsStep)
    .step(writeResultsStep)
    .build();
}
