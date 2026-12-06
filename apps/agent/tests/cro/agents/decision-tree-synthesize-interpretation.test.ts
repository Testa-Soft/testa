import { describe, expect, it } from 'vitest';
import { synthesizeInterpretation } from '../../../src/cro/agents/decision-tree-builder.js';

/**
 * The legacy frontend parser (`parseInterpretationSections` in
 * roadmapUtils.tsx) looks for:
 *   - lines matching /^(\d+)\.\s+(.+)/   → numbered section headers
 *   - lines matching /^\*\*([^*]+?):\*\*\s*(.*)/  → bold-labeled cards
 *
 * synthesizeInterpretation emits the markdown blob legacy parsers
 * expect, so they keep rendering correctly during the rollout window.
 */

describe('synthesizeInterpretation (back-compat markdown synthesis)', () => {
  it('emits both numbered sections when analysis + nextTest are present', () => {
    const out = synthesizeInterpretation({
      analysis: {
        outcome: 'Why It Won',
        summary: 'Lead paragraph.',
        insights: [{ title: 'Anchor', body: 'Body one.' }],
        conclusion: 'Wrap-up.',
      },
      nextTest: {
        testIdea: 'Plan Preview',
        hypothesis: 'If preview, abandonment falls.',
        rationale: 'Removes value-delivery delay.',
      },
    });

    expect(out).toContain('1. Why It Won');
    expect(out).toContain('Lead paragraph.');
    expect(out).toContain('**Anchor:** Body one.');
    expect(out).toContain('**Conclusion:** Wrap-up.');
    expect(out).toContain('2. Next Best Test');
    expect(out).toContain('**Test Idea:** Plan Preview');
    expect(out).toContain('**Hypothesis:** If preview, abandonment falls.');
    expect(out).toContain('**Why this makes sense:** Removes value-delivery delay.');
  });

  it('includes the optional bridge sentence between the section header and Test Idea', () => {
    const out = synthesizeInterpretation({
      analysis: {
        outcome: 'Why It Won',
        summary: 'Lead.',
        insights: [],
        conclusion: 'Wrap.',
      },
      nextTest: {
        bridge: 'Bridge sentence connecting analysis to next test.',
        testIdea: 'X',
        hypothesis: 'Y',
        rationale: 'Z',
      },
    });

    const idx2 = out.indexOf('2. Next Best Test');
    const idxBridge = out.indexOf('Bridge sentence connecting analysis to next test.');
    const idxTestIdea = out.indexOf('**Test Idea:**');

    expect(idx2).toBeGreaterThan(-1);
    expect(idxBridge).toBeGreaterThan(idx2);
    expect(idxTestIdea).toBeGreaterThan(idxBridge);
  });

  it('returns empty string when both sides are absent', () => {
    const out = synthesizeInterpretation({});
    expect(out).toBe('');
  });

  it('skips empty fields cleanly without emitting blank labels', () => {
    const out = synthesizeInterpretation({
      analysis: {
        outcome: 'Why It Lost',
        summary: '   ',
        insights: [
          { title: '', body: 'ignored' },
          { title: 'Real', body: 'Body.' },
        ],
        conclusion: '',
      },
      nextTest: {
        testIdea: 'X',
        hypothesis: '',
        rationale: 'Z',
      },
    });

    expect(out).toContain('1. Why It Lost');
    expect(out).toContain('**Real:** Body.');
    expect(out).not.toContain('**:**');
    expect(out).not.toContain('**Conclusion:**');
    expect(out).toContain('**Test Idea:** X');
    expect(out).not.toContain('**Hypothesis:**');
    expect(out).toContain('**Why this makes sense:** Z');
  });
});
