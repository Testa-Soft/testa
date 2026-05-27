/**
 * Section matcher — maps test ideas to section screenshots via lexical ranking.
 *
 * For each test idea, queries `"${name} ${hypothesis}"` against the section
 * index. Returns only matches with score > 0, sorted by match quality.
 */

import {
  rankLexical,
  tokenize,
} from "../../workflows/funnel-crawl/search/lexical-rank.js";
import type { SectionIndexEntry } from "../../workflows/funnel-crawl/schemas.js";

/** Minimal shape required for section matching — works with TestIdea or DecisionTreeNode. */
export interface MatchableTest {
  readonly id: string;
  readonly name: string;
  readonly hypothesis: string;
  readonly slug?: string;
  /**
   * Explicit URL path segment identifying which funnel page this test runs on.
   * Populated by the LLM during tree structure generation (e.g. "results",
   * "checkout", "" for the landing/home page). When present, overrides the
   * name-token page-affinity heuristic and restricts section search to the
   * matching page(s) first.
   */
  readonly targetPage?: string;
}

export interface SectionMatch {
  readonly testSlug: string;
  readonly hypothesis: string;
  readonly sectionEntry: SectionIndexEntry;
  readonly score: number;
}

/**
 * Match test ideas to section screenshots using lexical ranking.
 *
 * Each test idea generates a query from its name + hypothesis. The top-1
 * section match is returned if its score is > 0. Test ideas without a
 * positive match are silently skipped (no variation will be generated).
 *
 * Fallback chain (Priority 1 → 3):
 *
 *   1. **Explicit targetPage** (if idea.targetPage is set): filter sections
 *      whose pageRole === targetPage OR whose pageUrl path contains
 *      "/${targetPage}". If a positive match is found within those sections,
 *      use it immediately. Empty string "" targets the landing/home page
 *      (pageSeq === 1 fallback, first page in the crawl).
 *
 *   2. **Page-affinity heuristic**: if the test *name* contains a token that
 *      matches a pageRole present in the section index (e.g. "results" in
 *      "results-page-visual-credibility" matches pageRole:"results"), try
 *      ranking within that page's sections. If score > 0, use it.
 *
 *   3. **Global search**: rank all sections. Use if score > 0.
 *      Ties broken by pageSeq ascending (earlier funnel pages preferred).
 *
 *   4. **Silently skip**: no variation generated when global score == 0.
 */
export function matchTestsToSections(
  testIdeas: readonly MatchableTest[],
  sections: readonly SectionIndexEntry[],
): readonly SectionMatch[] {
  if (sections.length === 0) return [];

  // Pre-compute the set of distinct page roles present in the index so we
  // can check whether a test-name token happens to name a page role.
  const pageRolesInIndex = new Set(sections.map((s) => s.pageRole));

  const matches: SectionMatch[] = [];

  for (const idea of testIdeas) {
    const query = `${idea.name} ${idea.hypothesis}`;
    const nameTokens = new Set(tokenize(idea.name));

    // ── Priority 1: explicit targetPage annotation ────────────────────────
    // The LLM outputs this field during tree structure generation, giving us
    // an authoritative page pointer that doesn't rely on name heuristics.
    if (idea.targetPage !== undefined) {
      const tp = idea.targetPage.trim().toLowerCase();

      let candidateSections: SectionIndexEntry[];

      if (tp === "") {
        // Empty string = landing/home page. Use the first page in the crawl
        // (lowest pageSeq). If sections from pageSeq=1 exist, use those;
        // otherwise fall through to heuristic path.
        const minSeq = Math.min(...sections.map((s) => s.pageSeq));
        candidateSections = sections.filter((s) => s.pageSeq === minSeq);
      } else {
        // Match against pageRole (exact) or URL path segment (contains).
        candidateSections = sections.filter(
          (s) =>
            s.pageRole.toLowerCase() === tp ||
            s.pageUrl.toLowerCase().includes(`/${tp}`),
        );
      }

      if (candidateSections.length > 0) {
        const pageResults = rankLexical(query, candidateSections, 1);
        if (pageResults.length > 0 && pageResults[0]!.score > 0) {
          matches.push({
            testSlug: idea.slug ?? idea.id,
            hypothesis: idea.hypothesis,
            sectionEntry: pageResults[0]!.entry,
            score: pageResults[0]!.score,
          });
          continue;
        }
        // targetPage sections scored 0 (sparse/synthetic entry) — fall
        // through to heuristic page-affinity then global search.
      }
    }

    // ── Priority 2: page-affinity heuristic ──────────────────────────────
    // Check the name (not the full hypothesis) because name tokens are more
    // reliable signals: "results-page-visual-credibility" → "results",
    // "checkout-offer-clarity" → "checkout", etc.
    // Hypothesis text often includes phrases like "click-through to the
    // product page" that would falsely anchor to the product page.
    const targetPageRole = [...pageRolesInIndex].find((role) =>
      tokenize(role).some((t) => nameTokens.has(t)),
    );

    if (targetPageRole !== undefined) {
      const pageSections = sections.filter(
        (s) => s.pageRole === targetPageRole,
      );
      if (pageSections.length > 0) {
        const pageResults = rankLexical(query, pageSections, 1);
        if (pageResults.length > 0 && pageResults[0]!.score > 0) {
          matches.push({
            testSlug: idea.slug ?? idea.id,
            hypothesis: idea.hypothesis,
            sectionEntry: pageResults[0]!.entry,
            score: pageResults[0]!.score,
          });
          continue;
        }
        // No positive match within the target page (e.g. synthetic entry
        // scored 0 for some reason) — fall through to global search.
      }
    }

    // ── Priority 3: global search ─────────────────────────────────────────
    // No targetPage, no name-affinity match, or previous searches scored 0.
    // rankLexical already breaks score ties by pageSeq ascending so earlier
    // funnel pages are preferred when two sections score equally.
    const results = rankLexical(query, sections, 1);
    if (results.length > 0 && results[0]!.score > 0) {
      matches.push({
        testSlug: idea.slug ?? idea.id,
        hypothesis: idea.hypothesis,
        sectionEntry: results[0]!.entry,
        score: results[0]!.score,
      });
    }
  }

  return matches;
}
