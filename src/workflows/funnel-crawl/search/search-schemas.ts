/**
 * Schemas for the semantic section-search API.
 *
 * Two distinct shapes live here:
 *
 *   1. `SectionSearchRequestSchema` / `SectionSearchResponseSchema` — the
 *      public API contract for POST `/workflows/funnel-crawl/runs/:runId/sections/search`.
 *
 *   2. `SearchRankingSchema` — the internal DTO returned by the Haiku ranker.
 *      Contains only indices + scores + reasoning. We dereference indices to
 *      full `SectionIndexEntry` objects on our side, which prevents Haiku
 *      from fabricating fake sections.
 */

import { z } from "zod";
import { SectionIndexEntrySchema } from "../schemas.js";

// ─── Request ───

export const SECTION_SEARCH_QUERY_MAX_LEN = 500;
export const SECTION_SEARCH_TOPK_MIN = 1;
export const SECTION_SEARCH_TOPK_MAX = 10;
export const SECTION_SEARCH_TOPK_DEFAULT = 3;

export const SectionSearchRequestSchema = z.object({
  query: z.string().min(1).max(SECTION_SEARCH_QUERY_MAX_LEN),
  topK: z
    .number()
    .int()
    .min(SECTION_SEARCH_TOPK_MIN)
    .max(SECTION_SEARCH_TOPK_MAX)
    .default(SECTION_SEARCH_TOPK_DEFAULT),
});

export type SectionSearchRequest = z.infer<typeof SectionSearchRequestSchema>;

// ─── Haiku ranking DTO (internal) ───

/**
 * The ranking row returned by Haiku. `index` is a position into the candidate
 * array we passed into the prompt — we validate every row is in range and
 * drop any that aren't.
 */
export const SearchRankingRowSchema = z.object({
  index: z.number().int().min(0),
  score: z.number().min(0).max(100),
  reasoning: z.string().max(200),
});

export type SearchRankingRow = z.infer<typeof SearchRankingRowSchema>;

export const SearchRankingSchema = z.object({
  matches: z.array(SearchRankingRowSchema),
});

export type SearchRanking = z.infer<typeof SearchRankingSchema>;

// ─── Response ───

export const SearchStrategySchema = z.enum(["haiku", "lexical"]);
export type SearchStrategy = z.infer<typeof SearchStrategySchema>;

export const SectionSearchMatchSchema = z.object({
  rank: z.number().int().min(1),
  score: z.number(),
  /** Only set when strategy="haiku". Lexical ranking has no reasoning. */
  reasoning: z.string().optional(),
  semanticSlug: z.string(),
  screenshotUrl: z.string(),
  entry: SectionIndexEntrySchema,
});

export type SectionSearchMatch = z.infer<typeof SectionSearchMatchSchema>;

export const SectionSearchResponseDataSchema = z.object({
  query: z.string(),
  strategy: SearchStrategySchema,
  matches: z.array(SectionSearchMatchSchema),
});

export type SectionSearchResponseData = z.infer<
  typeof SectionSearchResponseDataSchema
>;
