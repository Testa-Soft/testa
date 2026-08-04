import { z } from "zod";

// ─── Input: reference to a funnel-crawl screenshot ───

export const ScreenshotRefSchema = z.object({
  runId: z.string().min(1),
  pageSlug: z.string().min(1),
  sectionSlug: z.string().min(1).optional(),
});

export type ScreenshotRef = z.infer<typeof ScreenshotRefSchema>;

// ─── Workflow input ───

export const VariationGeneratorInputSchema = z
  .object({
    /** Raw base64-encoded image (with or without data-URI prefix). */
    image: z.string().optional(),
    /** Reference to an existing funnel-crawl screenshot on disk. */
    screenshotRef: ScreenshotRefSchema.optional(),
    /** A/B test hypotheses — each one produces a separate variation. */
    hypotheses: z.array(z.string().min(1)).min(1).max(9),
    /** Optional human-readable name (used to derive a slugified runId). */
    name: z.string().optional(),
    /** Explicit runId — takes priority over `name`. */
    runId: z.string().optional(),
    /** Gemini model override. Default: gemini-2.5-flash-image (see gemini.ts). */
    model: z.string().optional(),
    /** Client-provided Gemini API key (overrides env var). */
    apiKey: z.string().optional(),
  })
  .refine((v) => v.image !== undefined || v.screenshotRef !== undefined, {
    message: "Either `image` or `screenshotRef` must be provided",
  });

export type VariationGeneratorInput = z.infer<
  typeof VariationGeneratorInputSchema
>;

// ─── Generate step output (internal) ───

export const GeneratedVariationSchema = z.object({
  hypothesis: z.string(),
  imageBase64: z.string(),
});

export const GenerateStepOutputSchema = z.object({
  runId: z.string(),
  sourceImageBase64: z.string(),
  mimeType: z.string(),
  variations: z.array(GeneratedVariationSchema),
});

export type GenerateStepOutput = z.infer<typeof GenerateStepOutputSchema>;

// ─── Final workflow output ───

export const VariationRefSchema = z.object({
  hypothesis: z.string(),
  url: z.string(),
  sizeBytes: z.number(),
});

export const VariationOutputSchema = z.object({
  runId: z.string(),
  manifestUrl: z.string(),
  sourceUrl: z.string(),
  variations: z.array(VariationRefSchema),
  count: z.number(),
});

export type VariationOutput = z.infer<typeof VariationOutputSchema>;
