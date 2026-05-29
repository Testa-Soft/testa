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
  /**
   * sectionRole of the section this test targets (e.g. "hero", "cta_banner",
   * "form"). When present alongside targetPage, enables deterministic lookup
   * without lexical scoring.
   */
  readonly targetSectionRole?: string;
  /**
   * hook of the specific section (e.g. "hair_match_promise"). Optional
   * disambiguator used when multiple sections share the same sectionRole on
   * the target page.
   */
  readonly targetSectionHook?: string;
}

export interface SectionMatch {
  readonly testSlug: string;
  readonly hypothesis: string;
  readonly sectionEntry: SectionIndexEntry;
  readonly score: number;
}

/**
 * Match test ideas to section screenshots.
 *
 * Fallback chain (Priority 1 → 4):
 *
 *   1. **Deterministic** (targetPage + targetSectionRole + optional hook):
 *      Filter by page, then by sectionRole, optionally by hook. Takes the
 *      first match by sectionSeq with sentinel score 999. No LLM scoring.
 *
 *   2. **Explicit targetPage + lexical** (targetPage set, role missing/unmatched):
 *      Filter to the target page's sections, then rank lexically.
 *
 *   3. **Page-affinity heuristic**: if the test *name* contains a token that
 *      matches a pageRole in the index, rank within that page's sections.
 *
 *   4. **Global lexical search**: rank all sections. Ties broken by pageSeq
 *      ascending (earlier funnel pages preferred).
 *
 *   Silently skip if no positive match is found.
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

    // ── Shared helper: resolve page-candidate sections from targetPage ─────
    // Used by both Priority 1 and Priority 2.
    const resolvePageCandidates = (tp: string): SectionIndexEntry[] => {
      if (tp === "") {
        // Empty string = landing/home page → first page (lowest pageSeq).
        const minSeq = Math.min(...sections.map((s) => s.pageSeq));
        return sections.filter((s) => s.pageSeq === minSeq);
      }
      return sections.filter(
        (s) =>
          s.pageRole.toLowerCase() === tp ||
          s.pageUrl.toLowerCase().includes(`/${tp}`),
      );
    };

    // ── Priority 1: deterministic lookup ─────────────────────────────────
    // The LLM emits targetPage + targetSectionRole (+ optional hook), all
    // copied verbatim from the section observations. No scoring needed.
    if (idea.targetPage !== undefined && idea.targetSectionRole !== undefined) {
      const tp = idea.targetPage.trim().toLowerCase();
      const role = idea.targetSectionRole.trim().toLowerCase();
      const pageCandidates = resolvePageCandidates(tp);

      if (pageCandidates.length > 0) {
        // Filter by sectionRole.
        let roleCandidates = pageCandidates.filter(
          (s) => s.sectionRole.toLowerCase() === role,
        );

        // Optionally narrow by hook.
        if (idea.targetSectionHook && roleCandidates.length > 1) {
          const hook = idea.targetSectionHook.trim().toLowerCase();
          const hookNarrowed = roleCandidates.filter(
            (s) => s.hook.toLowerCase() === hook,
          );
          // Only apply hook filter if it doesn't eliminate all candidates.
          if (hookNarrowed.length > 0) {
            roleCandidates = hookNarrowed;
          }
        }

        if (roleCandidates.length > 0) {
          // Sort by sectionSeq ascending — take the first on the page.
          const best = [...roleCandidates].sort(
            (a, b) => a.sectionSeq - b.sectionSeq,
          )[0]!;
          matches.push({
            testSlug: idea.slug ?? idea.id,
            hypothesis: idea.hypothesis,
            sectionEntry: best,
            score: 999, // sentinel — deterministic match, not scored
          });
          continue;
        }
        // Role not found on the target page — fall through to Priority 2
        // (lexical within page) before giving up on the page constraint.
      }
    }

    // ── Priority 2: explicit targetPage + lexical section ranking ─────────
    // targetPage is set but either targetSectionRole was missing or no
    // section matched the role. Rank lexically within the page's sections.
    if (idea.targetPage !== undefined) {
      const tp = idea.targetPage.trim().toLowerCase();
      const pageCandidates = resolvePageCandidates(tp);

      if (pageCandidates.length > 0) {
        const pageResults = rankLexical(query, pageCandidates, 1);
        if (pageResults.length > 0 && pageResults[0]!.score > 0) {
          matches.push({
            testSlug: idea.slug ?? idea.id,
            hypothesis: idea.hypothesis,
            sectionEntry: pageResults[0]!.entry,
            score: pageResults[0]!.score,
          });
          continue;
        }
        // Page sections scored 0 — fall through to heuristic / global.
      }
    }

    // ── Priority 3: page-affinity heuristic ──────────────────────────────
    // Check the name (not the full hypothesis) because name tokens are more
    // reliable signals: "results-page-visual-credibility" → "results",
    // "checkout-offer-clarity" → "checkout", etc.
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
      }
    }

    // ── Priority 4: global lexical search ────────────────────────────────
    // Last resort. rankLexical breaks score ties by pageSeq ascending so
    // earlier funnel pages are preferred when two sections score equally.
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
