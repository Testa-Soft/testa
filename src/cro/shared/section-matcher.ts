/**
 * Section matcher — maps test ideas to section screenshots via lexical ranking.
 *
 * For each test idea, queries `"${name} ${hypothesis}"` against the section
 * index. Returns only matches with score > 0, sorted by match quality.
 */

import { rankLexical } from "../../workflows/funnel-crawl/search/lexical-rank.js";
import type { SectionIndexEntry } from "../../workflows/funnel-crawl/schemas.js";

/** Minimal shape required for section matching — works with TestIdea or DecisionTreeNode. */
export interface MatchableTest {
  readonly id: string;
  readonly name: string;
  readonly hypothesis: string;
  readonly slug?: string;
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
 */
export function matchTestsToSections(
  testIdeas: readonly MatchableTest[],
  sections: readonly SectionIndexEntry[],
): readonly SectionMatch[] {
  if (sections.length === 0) return [];

  const matches: SectionMatch[] = [];

  for (const idea of testIdeas) {
    const query = `${idea.name} ${idea.hypothesis}`;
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
