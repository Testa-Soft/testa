/**
 * Unit tests for the multimodal, confidence-gated section-match fallback.
 * The LLM call + image loader are mocked; we assert the precision-first
 * policy: only HIGH-confidence, valid picks become matches — everything else
 * is skipped (never guessed), and failures degrade to skips (no throw).
 */

import { describe, expect, it, vi } from 'vitest';
import {
  LLM_MATCH_SCORE,
  type MatchableNode,
  type SectionChoice,
  matchNodesToSectionsMultimodal,
} from '../../../src/cro/shared/section-matcher-llm.js';
import type { SectionIndexEntry } from '../../../src/workflows/funnel-crawl/schemas.js';

function section(overrides: Partial<SectionIndexEntry> = {}): SectionIndexEntry {
  return {
    semanticSlug: 'home/content__x',
    runId: 'run1',
    pageSeq: 1,
    pageRole: 'home',
    pageUrl: 'https://x.com/',
    sectionSeq: 1,
    sectionRole: 'content',
    hook: 'x',
    label: 'Section',
    screenshotPath: '/screenshots/run1/pages/1-home/sections/1-x.jpg',
    screenshotAbsolutePath: '/abs/run1/1-x.jpg',
    sizeBytes: 100,
    ...overrides,
  } as SectionIndexEntry;
}

const node: MatchableNode = {
  slug: 'cta-test',
  name: 'Hero CTA',
  hypothesis: 'Add a CTA',
  targetSectionRole: 'hero',
};

const sections = [
  section({
    semanticSlug: 'home/content__a',
    sectionSeq: 1,
    screenshotAbsolutePath: '/abs/a.jpg',
    label: 'A',
  }),
  section({
    semanticSlug: 'home/content__b',
    sectionSeq: 2,
    screenshotAbsolutePath: '/abs/b.jpg',
    label: 'B',
  }),
];

function deps(choice: SectionChoice | (() => Promise<SectionChoice>)) {
  const logs = { info: vi.fn(), warning: vi.fn() };
  return {
    logs,
    d: {
      generate: typeof choice === 'function' ? vi.fn(choice) : vi.fn(async () => choice),
      loadImage: vi.fn(async (p: string) => ({
        inlineData: { mimeType: 'image/jpeg', data: `img:${p}` },
      })),
      logger: logs,
    },
  };
}

describe('matchNodesToSectionsMultimodal', () => {
  it('accepts a HIGH-confidence, valid pick as a match', async () => {
    const { d } = deps({ chosenIndex: 2, confidence: 'high', reasoning: 'clearly the hero' });
    const { matches, skipped } = await matchNodesToSectionsMultimodal([node], sections, d);
    expect(skipped).toHaveLength(0);
    expect(matches).toHaveLength(1);
    expect(matches[0]!.testSlug).toBe('cta-test');
    expect(matches[0]!.sectionEntry.semanticSlug).toBe('home/content__b'); // index 2 → second candidate
    expect(matches[0]!.score).toBe(LLM_MATCH_SCORE);
  });

  it('SKIPS a medium/low-confidence pick (precision over recall)', async () => {
    const { d } = deps({ chosenIndex: 1, confidence: 'medium', reasoning: 'maybe' });
    const { matches, skipped } = await matchNodesToSectionsMultimodal([node], sections, d);
    expect(matches).toHaveLength(0);
    expect(skipped).toEqual(['cta-test']);
  });

  it('SKIPS when the model returns chosenIndex null', async () => {
    const { d } = deps({ chosenIndex: null, confidence: 'high', reasoning: 'none fit' });
    const { matches, skipped } = await matchNodesToSectionsMultimodal([node], sections, d);
    expect(matches).toHaveLength(0);
    expect(skipped).toEqual(['cta-test']);
  });

  it('SKIPS an out-of-range index instead of crashing', async () => {
    const { d } = deps({ chosenIndex: 99, confidence: 'high', reasoning: 'bad index' });
    const { matches, skipped } = await matchNodesToSectionsMultimodal([node], sections, d);
    expect(matches).toHaveLength(0);
    expect(skipped).toEqual(['cta-test']);
  });

  it('degrades a failed match call to a skip (never throws)', async () => {
    const { d } = deps(async () => {
      throw new Error('429 overloaded');
    });
    const { matches, skipped } = await matchNodesToSectionsMultimodal([node], sections, d);
    expect(matches).toHaveLength(0);
    expect(skipped).toEqual(['cta-test']);
  });

  it('loads via resolvePath when provided (re-rooted disk path, not the baked absolute)', async () => {
    const { d } = deps({ chosenIndex: 1, confidence: 'high', reasoning: 'ok' });
    const resolvePath = vi.fn((s: SectionIndexEntry) => `/app/storage/reroot/${s.sectionSeq}.jpg`);
    const { matches } = await matchNodesToSectionsMultimodal([node], sections, {
      ...d,
      resolvePath,
    });
    expect(resolvePath).toHaveBeenCalledTimes(2); // one per candidate
    // loadImage received the RE-ROOTED path, never the stored screenshotAbsolutePath
    expect(d.loadImage).toHaveBeenCalledWith('/app/storage/reroot/1.jpg');
    expect(d.loadImage).not.toHaveBeenCalledWith('/abs/a.jpg');
    expect(matches).toHaveLength(1);
  });

  it('skips (no crash) when there are no candidate sections', async () => {
    const { d } = deps({ chosenIndex: 1, confidence: 'high', reasoning: 'x' });
    const { matches, skipped } = await matchNodesToSectionsMultimodal([node], [], d);
    expect(matches).toHaveLength(0);
    expect(skipped).toEqual(['cta-test']);
    expect(d.generate).not.toHaveBeenCalled();
  });
});
