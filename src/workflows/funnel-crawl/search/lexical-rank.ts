/**
 * Deterministic lexical ranker for section search.
 *
 * The ranker is the fallback path when the Haiku ranker is unavailable (API
 * down, timeout, malformed response). It must always return something as
 * long as the manifest has sections — clients should never see a 500 on the
 * search endpoint just because Anthropic is having a bad day.
 *
 * Scoring
 * -------
 * For each section we build a weighted token bag:
 *
 *   headingText × 3   (strongest signal — the actual visible heading)
 *   label       × 2   (extracted CTA / link text)
 *   pageRole    × 2   (page bucket, e.g. "home", "pricing")
 *   sectionRole × 2   (section bucket, e.g. "hero", "features")
 *   pageUrl     × 1   (path segments)
 *   hook        × 1   (short content hook)
 *
 * The score for a section is the sum, over each query token, of the weight
 * of that token in the section's bag (0 if absent). Ties are broken by
 * `pageSeq` then `sectionSeq` ascending so results are stable across runs.
 *
 * Zero-match fallback
 * -------------------
 * If every section scores zero, we return the first `topK` entries in
 * manifest order. Clients still get *something* — better than a blank UI.
 * The response will carry `strategy: "lexical"` in either case.
 */

import type { SectionIndexEntry } from "../schemas.js";
import type { SectionSearchMatch } from "./search-schemas.js";

const STOPWORDS = new Set<string>([
  "the",
  "a",
  "an",
  "on",
  "in",
  "of",
  "for",
  "to",
  "and",
  "or",
  "is",
  "at",
  "by",
  "be",
  "it",
  "with",
  "as",
  "this",
  "that",
]);

const MIN_TOKEN_LEN = 2;

/**
 * Lowercase, split on non-alnum, drop stopwords and tokens shorter than
 * `MIN_TOKEN_LEN`. Deduplicated. Order is not meaningful.
 */
export function tokenize(input: string | undefined | null): string[] {
  if (input === undefined || input === null || input === "") return [];
  const lowered = input.toLowerCase();
  const rawTokens = lowered.split(/[^a-z0-9]+/);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const t of rawTokens) {
    if (t.length < MIN_TOKEN_LEN) continue;
    if (STOPWORDS.has(t)) continue;
    if (seen.has(t)) continue;
    seen.add(t);
    out.push(t);
  }
  return out;
}

interface WeightedBag {
  readonly bag: ReadonlyMap<string, number>;
}

/**
 * Build the weighted token bag for a single section. Each source field
 * contributes its weight to every one of its tokens — duplicates across
 * fields accumulate (so "pricing" appearing in both `pageRole` and `label`
 * ends up with weight 4).
 */
function buildBag(entry: SectionIndexEntry): WeightedBag {
  const bag = new Map<string, number>();

  const addTokens = (field: string | undefined, weight: number): void => {
    for (const token of tokenize(field)) {
      bag.set(token, (bag.get(token) ?? 0) + weight);
    }
  };

  addTokens(entry.headingText, 3);
  addTokens(entry.label, 2);
  addTokens(entry.pageRole, 2);
  addTokens(entry.sectionRole, 2);
  addTokens(urlPath(entry.pageUrl), 1);
  addTokens(entry.hook, 1);

  return { bag };
}

/** Extract the pathname from a URL string; fall back to the raw input. */
function urlPath(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return url;
  }
}

/**
 * Score a section against a set of query tokens. Returns the sum of the
 * section's bag weights for each query token, 0 if none match.
 */
export function scoreSection(
  queryTokens: readonly string[],
  entry: SectionIndexEntry,
): number {
  if (queryTokens.length === 0) return 0;
  const { bag } = buildBag(entry);
  let total = 0;
  for (const token of queryTokens) {
    total += bag.get(token) ?? 0;
  }
  return total;
}

interface ScoredSection {
  readonly entry: SectionIndexEntry;
  readonly score: number;
  readonly manifestOrder: number;
}

/**
 * Rank sections against a query and return the top K matches.
 *
 * Always returns at most `topK` matches. If every section scores zero, the
 * first `topK` sections in manifest order are returned with score 0 — this
 * ensures the client never sees an empty result when sections exist.
 *
 * When `sections.length === 0` the result is an empty array.
 * `topK` is clamped to `sections.length`.
 */
export function rankLexical(
  query: string,
  sections: readonly SectionIndexEntry[],
  topK: number,
): SectionSearchMatch[] {
  if (sections.length === 0 || topK <= 0) return [];

  const clampedTopK = Math.min(topK, sections.length);
  const queryTokens = tokenize(query);

  const scored: ScoredSection[] = sections.map((entry, manifestOrder) => ({
    entry,
    score: scoreSection(queryTokens, entry),
    manifestOrder,
  }));

  const anyHit = scored.some((s) => s.score > 0);

  if (!anyHit) {
    // Zero-score fallback: first K in manifest order.
    return scored
      .slice(0, clampedTopK)
      .map((s, i) => toMatch(s, i + 1, 0));
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.entry.pageSeq !== b.entry.pageSeq) {
      return a.entry.pageSeq - b.entry.pageSeq;
    }
    if (a.entry.sectionSeq !== b.entry.sectionSeq) {
      return a.entry.sectionSeq - b.entry.sectionSeq;
    }
    return a.manifestOrder - b.manifestOrder;
  });

  return scored
    .slice(0, clampedTopK)
    .map((s, i) => toMatch(s, i + 1, s.score));
}

function toMatch(
  scored: ScoredSection,
  rank: number,
  score: number,
): SectionSearchMatch {
  return {
    rank,
    score,
    semanticSlug: scored.entry.semanticSlug,
    screenshotUrl: scored.entry.screenshotPath,
    entry: scored.entry,
  };
}
