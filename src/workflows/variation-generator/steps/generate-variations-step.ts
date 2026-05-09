import { promises as fs } from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { WorkflowStep } from "../../../core/types.js";
import {
  VariationGeneratorInputSchema,
  GenerateStepOutputSchema,
  type VariationGeneratorInput,
  type GenerateStepOutput,
} from "../schemas.js";
import { generateBatch, DEFAULT_VARIATION_MODEL } from "../gemini.js";
import { resolveVariationRunId } from "../storage/variation-store.js";
import { SCREENSHOT_ROOT } from "../../funnel-crawl/storage/screenshot-store.js";
import {
  createGeminiClient,
  isGeminiConfigured,
} from "../../../cro/shared/gemini.js";

/**
 * Step 1: Resolve the source image and call Gemini for each hypothesis.
 *
 * Accepts either raw base64 (`image`) or a reference to an existing
 * funnel-crawl screenshot on disk (`screenshotRef`).
 */
export const generateVariationsStep: WorkflowStep<
  VariationGeneratorInput,
  GenerateStepOutput
> = {
  id: "generate-variations",
  name: "Generate Variations",
  description:
    "Resolves the source image and calls Gemini to generate an A/B variation for each hypothesis",
  dependencies: [],
  inputSchema: VariationGeneratorInputSchema as z.ZodType<VariationGeneratorInput>,
  outputSchema: GenerateStepOutputSchema,

  async execute(input, context) {
    // ── Resolve source image ──
    let base64: string;
    let mimeType: string;

    if (input.image) {
      // Strip data-URI prefix if present
      if (input.image.includes(",")) {
        const parts = input.image.split(",");
        base64 = parts[1] ?? input.image;
        mimeType = input.image.includes("image/png")
          ? "image/png"
          : "image/jpeg";
      } else {
        base64 = input.image;
        mimeType = "image/jpeg";
      }
    } else if (input.screenshotRef) {
      const ref = input.screenshotRef;
      const filename = ref.sectionSlug
        ? path.join(
            SCREENSHOT_ROOT,
            ref.runId,
            "pages",
            ref.pageSlug,
            "sections",
            `${ref.sectionSlug}.jpg`,
          )
        : path.join(
            SCREENSHOT_ROOT,
            ref.runId,
            "pages",
            ref.pageSlug,
            "full.jpg",
          );

      const buffer = await fs.readFile(filename);
      base64 = buffer.toString("base64");
      mimeType = "image/jpeg";
    } else {
      throw new Error("Either `image` or `screenshotRef` must be provided");
    }

    // ── Resolve runId ──
    const runId = await resolveVariationRunId({
      runId: input.runId,
      name: input.name,
      fallbackId: context.runId,
    });

    // ── Call Gemini ──
    // Routes through the dual-mode factory: Vertex AI (Express API key)
    // when GEMINI_VERTEX_API_KEY is set, else direct Gemini API. An
    // explicit input.apiKey forces direct mode with that key — preserves
    // back-compat for callers passing keys at request time.
    if (!input.apiKey && !isGeminiConfigured()) {
      throw new Error(
        "Gemini is not configured. Set GEMINI_VERTEX_API_KEY (preferred) or GEMINI_API_KEY_NEW, or pass `apiKey` in the request.",
      );
    }

    const client = input.apiKey
      ? createGeminiClient({ mode: "direct", apiKey: input.apiKey })
      : createGeminiClient();
    const model = input.model ?? DEFAULT_VARIATION_MODEL;

    const variations = await generateBatch(
      client,
      model,
      base64,
      mimeType,
      input.hypotheses,
    );

    return {
      runId,
      sourceImageBase64: base64,
      mimeType,
      variations: variations.map((v) => ({
        hypothesis: v.hypothesis,
        imageBase64: v.imageBase64,
      })),
    };
  },
};
