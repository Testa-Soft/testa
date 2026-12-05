/**
 * Zod + Anthropic-tool schemas for the classify-page Haiku call.
 *
 * Haiku receives one page at a time (a `RawPageRecord` serialized as
 * text — no vision, no screenshots) and is asked to return a canonical
 * `pageRole` plus per-section `{sectionSeq, sectionRole, hook}` triples.
 * The response is later merged with the raw page by
 * `applyClassification()` which handles collisions, fallbacks, and
 * slug allocation.
 *
 * Fixed vocabularies:
 *   - `PAGE_ROLE_VOCAB`    — the only `pageRole` values the model may
 *     return. Anything else → schema parse fails → fallback.
 *   - `SECTION_ROLE_VOCAB` — same story for `sectionRole`.
 *
 * The `hook` segment is free-form (short, slug-shaped) so the classifier
 * can capture product-specific angles (e.g. `free_trial`,
 * `lab_test_flow`). It's constrained to `SEMANTIC_SEGMENT_RE` so the
 * output drops straight into `buildSemanticSlug()` without extra
 * sanitization.
 */
import { z } from "zod";
import {
  HOOK_MAX_LEN,
  SEMANTIC_SEGMENT_RE,
} from "../schemas.js";

// ─── Fixed vocabularies ───

export const PAGE_ROLE_VOCAB = [
  "home",
  "landing",
  "pricing",
  "product",
  "product_listing",
  "checkout",
  "results",
  "signup",
  "login",
  "blog",
  "docs",
  "about",
  "contact",
  "other",
] as const;

export type PageRoleVocab = (typeof PAGE_ROLE_VOCAB)[number];

export const SECTION_ROLE_VOCAB = [
  "hero",
  "features",
  "how_it_works",
  "testimonials",
  "pricing",
  "faq",
  "cta_banner",
  "footer",
  "nav",
  "stats",
  "logos",
  "comparison",
  "form",
  "gallery",
  "content",
  "other",
] as const;

export type SectionRoleVocab = (typeof SECTION_ROLE_VOCAB)[number];

// ─── Per-section classification ───

/**
 * One section classification as returned by Haiku. `sectionSeq` is the
 * raw section's 1-based sequence index so `applyClassification` can
 * re-attach the classification to the correct section without relying
 * on array ordering.
 */
export const ClassifyLlmSectionSchema = z.object({
  sectionSeq: z.number().int().min(1),
  sectionRole: z.enum(SECTION_ROLE_VOCAB),
  hook: z.string().regex(SEMANTIC_SEGMENT_RE).max(HOOK_MAX_LEN),
});

export type ClassifyLlmSection = z.infer<typeof ClassifyLlmSectionSchema>;

// ─── Per-page classification ───

/**
 * Full per-page classification returned by Haiku. The `sections` array
 * may be shorter than the raw section count (the model drops sections
 * it can't classify) — `applyClassification` fills the gaps from the
 * label-derived fallback and marks the page `classifiedBy: "haiku-partial"`.
 */
export const ClassifyLlmPageSchema = z.object({
  pageRole: z.enum(PAGE_ROLE_VOCAB),
  sections: z.array(ClassifyLlmSectionSchema),
});

export type ClassifyLlmPage = z.infer<typeof ClassifyLlmPageSchema>;

/**
 * Anthropic tool `input_schema` mirror of {@link ClassifyLlmPageSchema}.
 * Kept as a plain object so the Anthropic SDK accepts it directly.
 */
export const CLASSIFY_PAGE_TOOL_INPUT_SCHEMA = {
  type: "object",
  required: ["pageRole", "sections"],
  properties: {
    pageRole: {
      type: "string",
      enum: [...PAGE_ROLE_VOCAB],
      description: "Canonical page role from the fixed vocabulary.",
    },
    sections: {
      type: "array",
      description:
        "One entry per raw section the page has. Omit a section if you cannot classify it.",
      items: {
        type: "object",
        required: ["sectionSeq", "sectionRole", "hook"],
        properties: {
          sectionSeq: {
            type: "integer",
            minimum: 1,
            description: "1-based sequence index from the input page.",
          },
          sectionRole: {
            type: "string",
            enum: [...SECTION_ROLE_VOCAB],
            description: "Canonical section role from the fixed vocabulary.",
          },
          hook: {
            type: "string",
            maxLength: HOOK_MAX_LEN,
            description:
              "Short lowercase slug (a-z, 0-9, _, -) capturing the section's distinctive content hook — e.g. 'free_trial', 'lab_test_flow', 'money_back'.",
          },
        },
      },
    },
  },
} as const;

/**
 * Neutral empty-classification factory — used when the Haiku call fails
 * or the response fails schema parsing. The downstream merge function
 * interprets this as "no LLM signal, use full fallback" and marks the
 * page `classifiedBy: "fallback"`.
 */
export function emptyClassifyLlmPage(): ClassifyLlmPage {
  return { pageRole: "other", sections: [] };
}
