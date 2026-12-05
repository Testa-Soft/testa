/**
 * Multimodal, confidence-gated section matcher — the fallback for roadmap
 * test nodes that the deterministic role/page/hook matcher can't place (e.g.
 * when crawl classification collapsed every section to generic `content`, so
 * a node targeting `hero`/`form`/`testimonials` matches nothing).
 *
 * For each unplaced node it shows Claude the candidate section SCREENSHOTS and
 * asks which one the test idea targets. Precision-first: ONLY a high-confidence
 * pick produces a match — a wrong section in a paid variation is as bad as a
 * missing one (refund-worthy), so an unsure node is SKIPPED, never guessed.
 * The deliberately-dropped lexical tier is what used to produce coincidental
 * wrong matches; this replaces it with a visual, confident decision.
 */

import { z } from 'zod';
import type { SectionIndexEntry } from '../../workflows/funnel-crawl/schemas.js';
import type { SectionMatch } from './section-matcher.js';
import type { ImagePart } from './types.js';

/** Sentinel score for an LLM-fallback match (below deterministic 999). */
export const LLM_MATCH_SCORE = 900;

/** Max candidate section screenshots per node — bounds tokens/cost. */
const MAX_CANDIDATES = 8;

/** A roadmap/test node needing a section (subset of DecisionTreeNode). */
export interface MatchableNode {
  readonly slug: string;
  readonly name: string;
  readonly hypothesis: string;
  readonly targetPage?: string;
  readonly targetSectionRole?: string;
}

/** Structured decision the model returns per node. */
export const SectionChoiceSchema = z.object({
  /** 1-based index into the candidate list, or null when none clearly fits. */
  chosenIndex: z.number().int().nullable(),
  confidence: z.enum(['high', 'medium', 'low']),
  reasoning: z.string(),
});
export type SectionChoice = z.infer<typeof SectionChoiceSchema>;

export interface MultimodalMatchDeps {
  /** Multimodal structured Claude call. Bound by the caller to a client + observability. */
  readonly generate: (args: {
    readonly prompt: string;
    readonly imageParts: readonly ImagePart[];
    readonly schema: z.ZodType<SectionChoice>;
    readonly promptName: string;
  }) => Promise<SectionChoice>;
  /** Load a section screenshot (absolute path) → ImagePart. */
  readonly loadImage: (absolutePath: string) => Promise<ImagePart>;
  /**
   * Resolve an entry to its on-disk path in the current environment. Defaults
   * to the stored `screenshotAbsolutePath`, but the caller injects a re-rooting
   * resolver so a host path baked at crawl time still loads inside the
   * container (see `resolveSectionDiskPath`).
   */
  readonly resolvePath?: (entry: SectionIndexEntry) => string;
  readonly logger: { info: (m: string) => void; warning: (m: string) => void };
}

export interface MultimodalMatchResult {
  readonly matches: SectionMatch[];
  /** Nodes with no confident section — skipped (not guessed). For visibility. */
  readonly skipped: readonly string[];
}

export async function matchNodesToSectionsMultimodal(
  nodes: readonly MatchableNode[],
  sectionIndex: readonly SectionIndexEntry[],
  deps: MultimodalMatchDeps,
): Promise<MultimodalMatchResult> {
  const matches: SectionMatch[] = [];
  const skipped: string[] = [];

  for (const node of nodes) {
    const candidates = pickCandidates(node, sectionIndex).slice(0, MAX_CANDIDATES);
    if (candidates.length === 0) {
      deps.logger.info(`[section-match:llm] "${node.name}": no candidate sections — skipped`);
      skipped.push(node.slug);
      continue;
    }

    let images: ImagePart[];
    try {
      images = await Promise.all(
        candidates.map((c) =>
          deps.loadImage(deps.resolvePath ? deps.resolvePath(c) : c.screenshotAbsolutePath),
        ),
      );
    } catch (err) {
      deps.logger.warning(
        `[section-match:llm] "${node.name}": could not load section images — skipped: ${err instanceof Error ? err.message : String(err)}`,
      );
      skipped.push(node.slug);
      continue;
    }

    let choice: SectionChoice;
    try {
      choice = await deps.generate({
        prompt: buildPrompt(node, candidates),
        imageParts: images,
        schema: SectionChoiceSchema,
        promptName: 'section-match-fallback',
      });
    } catch (err) {
      deps.logger.warning(
        `[section-match:llm] "${node.name}": match call failed — skipped: ${err instanceof Error ? err.message : String(err)}`,
      );
      skipped.push(node.slug);
      continue;
    }

    const idx = choice.chosenIndex;
    const valid = idx !== null && idx >= 1 && idx <= candidates.length;
    if (!valid || choice.confidence !== 'high') {
      deps.logger.info(
        `[section-match:llm] "${node.name}": no confident section (${choice.confidence}: ${choice.reasoning.slice(0, 100)}) — variation skipped`,
      );
      skipped.push(node.slug);
      continue;
    }

    const chosen = candidates[idx - 1]!;
    deps.logger.info(
      `[section-match:llm] "${node.name}" → ${chosen.semanticSlug} (high confidence)`,
    );
    matches.push({
      testSlug: node.slug,
      hypothesis: node.hypothesis,
      sectionEntry: chosen,
      score: LLM_MATCH_SCORE,
    });
  }

  return { matches, skipped };
}

/**
 * Candidate sections for a node. When `targetPage` resolves to a page in the
 * index, constrain to that page; otherwise fall back to home/landing, then to
 * everything — so there's always a candidate set to reason over.
 */
function pickCandidates(
  node: MatchableNode,
  sectionIndex: readonly SectionIndexEntry[],
): SectionIndexEntry[] {
  const tp = (node.targetPage ?? '').trim().toLowerCase();

  if (tp !== '') {
    const onPage = sectionIndex.filter(
      (s) => s.pageUrl.toLowerCase().includes(tp) || s.pageRole.toLowerCase() === tp,
    );
    if (onPage.length > 0) return onPage;
  }

  const home = sectionIndex.filter((s) => s.pageRole === 'home' || s.pageRole === 'landing');
  return home.length > 0 ? [...home] : [...sectionIndex];
}

function buildPrompt(node: MatchableNode, candidates: readonly SectionIndexEntry[]): string {
  const list = candidates
    .map(
      (c, i) =>
        `${i + 1}. role=${c.sectionRole}, hook=${c.hook}, label="${c.label}"${c.headingText ? `, heading="${c.headingText}"` : ''}`,
    )
    .join('\n');

  return `You match a CRO A/B test idea to the exact page SECTION it targets, so we can generate a redesigned variation image of that section. Picking the WRONG section is worse than picking none.

TEST IDEA
- name: ${node.name}
- hypothesis: ${node.hypothesis}${node.targetSectionRole ? `\n- intended section type: ${node.targetSectionRole}` : ''}

The ${candidates.length} candidate sections are attached as images IN ORDER, described here:
${list}

Return JSON:
- chosenIndex: 1-based index of the section this test idea is about, or null if NONE clearly matches.
- confidence: "high" ONLY if you are sure this is the right section; otherwise "medium" or "low".
- reasoning: one sentence.

Be strict. If nothing clearly matches the test idea, return chosenIndex null with low confidence.`;
}
