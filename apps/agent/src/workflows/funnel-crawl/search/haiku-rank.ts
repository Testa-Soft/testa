/**
 * Haiku-powered semantic ranker for section search.
 *
 * Calls Haiku with a numbered list of candidate sections and a natural
 * language query, asks it to return the top-K best matches as ranked
 * `{index, score, reasoning}` rows, then dereferences those indices back to
 * the original `SectionIndexEntry` objects.
 *
 * Indices are validated: any row whose `index` is out of range is dropped.
 * If the resulting list is empty (or the call throws / times out), the
 * function throws so the caller can fall through to lexical ranking.
 *
 * The prompt carries only metadata (label, headingText, pageUrl, roles) —
 * never pixel content — so prompt injection surface is limited to whatever
 * strings the crawler already extracted from the page. The ranker cannot
 * cause file writes, renames, or anything outside its pure return value.
 */

import type { ClaudeClient } from "../../../ai/claude-client.js";
import { AiError } from "../../../core/errors.js";
import type { SectionIndexEntry } from "../schemas.js";
import {
  SearchRankingSchema,
  type SectionSearchMatch,
} from "./search-schemas.js";

/** Default timeout for the Haiku call. */
export const HAIKU_RANK_DEFAULT_TIMEOUT_MS = 10_000;

/**
 * Cap on how many candidate sections we pass to Haiku. Prevents the prompt
 * from blowing past the context window on runs with thousands of sections.
 * The lexical fallback still ranks the full set.
 */
export const HAIKU_RANK_MAX_CANDIDATES = 200;

const SYSTEM_PROMPT = `You are a semantic section-router for a web crawler.

You receive a natural-language query and a numbered list of screenshot sections extracted from a crawled website. Your job: pick the top-K sections that best match the query and return them as a JSON object with a "matches" array.

Each match must contain:
  - index: the row number (integer, zero-based) from the candidate list
  - score: relevance from 0-100 (100 = perfect match, 0 = unrelated)
  - reasoning: one short sentence (max 120 chars) explaining why this section matches

Rules:
  - Return EXACTLY the top-K best matches, ordered by relevance descending
  - Only use indices from the provided list — never fabricate rows
  - If fewer than K sections are genuinely relevant, return only the relevant ones
  - If NO sections match, return an empty matches array
  - Do NOT output anything outside the JSON object. No prose, no markdown, no code blocks.`;

interface Candidate {
  readonly index: number;
  readonly label: string;
  readonly headingText: string;
  readonly pageUrl: string;
  readonly pageRole: string;
  readonly sectionRole: string;
  readonly hook: string;
}

function toCandidate(entry: SectionIndexEntry, index: number): Candidate {
  return {
    index,
    label: entry.label,
    headingText: entry.headingText ?? "",
    pageUrl: entry.pageUrl,
    pageRole: entry.pageRole,
    sectionRole: entry.sectionRole,
    hook: entry.hook,
  };
}

/** Build the user-facing prompt body. Pure, used by tests. */
export function buildRankingPrompt(
  query: string,
  candidates: readonly Candidate[],
  topK: number,
): string {
  const candidateLines = candidates
    .map((c) => {
      const heading = c.headingText ? ` | heading: "${c.headingText}"` : "";
      return `${c.index}. page=${c.pageRole} (${c.pageUrl}) | section=${c.sectionRole} | label: "${c.label}"${heading} | hook=${c.hook}`;
    })
    .join("\n");

  return `Query: ${query}

Top-K: ${topK}

Candidate sections (${candidates.length} total):
${candidateLines}

Return the top ${topK} matches as JSON.`;
}

export interface RankHaikuOptions {
  readonly timeoutMs?: number;
}

/**
 * Rank sections against the query using Haiku. Throws on timeout, API error,
 * parse failure, or when zero valid matches are returned — the caller
 * should catch and fall through to lexical ranking.
 */
export async function rankHaiku(
  claude: ClaudeClient,
  query: string,
  sections: readonly SectionIndexEntry[],
  topK: number,
  options: RankHaikuOptions = {},
): Promise<SectionSearchMatch[]> {
  if (sections.length === 0) {
    throw new AiError("rankHaiku called with zero sections");
  }

  const timeoutMs = options.timeoutMs ?? HAIKU_RANK_DEFAULT_TIMEOUT_MS;
  const cappedSections = sections.slice(0, HAIKU_RANK_MAX_CANDIDATES);
  const candidates = cappedSections.map((entry, i) => toCandidate(entry, i));
  const prompt = buildRankingPrompt(query, candidates, topK);

  const ranking = await withTimeout(
    claude.completeStructured(prompt, SearchRankingSchema, {
      system: SYSTEM_PROMPT,
      temperature: 0,
      maxTokens: 512,
    }),
    timeoutMs,
  );

  const matches: SectionSearchMatch[] = [];
  let rank = 1;
  for (const row of ranking.matches) {
    if (!Number.isInteger(row.index)) continue;
    if (row.index < 0 || row.index >= cappedSections.length) continue;
    const entry = cappedSections[row.index]!;
    matches.push({
      rank,
      score: row.score,
      reasoning: row.reasoning,
      semanticSlug: entry.semanticSlug,
      screenshotUrl: entry.screenshotPath,
      entry,
    });
    rank++;
    if (matches.length >= topK) break;
  }

  if (matches.length === 0) {
    throw new AiError("Haiku ranker returned zero valid matches");
  }

  return matches;
}

/** Race a promise against a timeout. Used only by rankHaiku. */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new AiError(`Haiku rank timed out after ${ms}ms`));
    }, ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      },
    );
  });
}
