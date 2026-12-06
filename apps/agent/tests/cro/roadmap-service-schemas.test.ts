import { describe, expect, it } from 'vitest';
import { nodeBranchesSchema } from '../../src/cro/roadmap/service.js';

/**
 * The Phase 2 per-node call returns three branches (win/loss/inconclusive).
 * Each branch must contain a structured `analysis` + `nextTest`. These
 * tests pin the schema contract — if anyone loosens a required field,
 * one of these breaks before it reaches production.
 */

const validBranchContent = {
  analysis: {
    outcome: 'Why It Won',
    summary: 'Lead paragraph.',
    insights: [{ title: 'Anchor', body: 'Paragraph one.' }],
    conclusion: 'Wrap-up sentence.',
  },
  nextTest: {
    testIdea: 'Show Plan Preview Before Email Capture',
    hypothesis: 'If preview, abandonment falls.',
    rationale: 'Removes value-delivery delay at email gate.',
  },
};

describe('nodeBranchesSchema (Phase 2 per-node)', () => {
  it('accepts a canonical Claude response', () => {
    const parsed = nodeBranchesSchema.safeParse({
      win: validBranchContent,
      loss: {
        ...validBranchContent,
        analysis: { ...validBranchContent.analysis, outcome: 'Why It Lost' },
      },
      inconclusive: {
        ...validBranchContent,
        analysis: { ...validBranchContent.analysis, outcome: 'Why It Was Inconclusive' },
      },
    });
    expect(parsed.success).toBe(true);
  });

  it('accepts an optional bridge sentence', () => {
    const parsed = nodeBranchesSchema.safeParse({
      win: {
        ...validBranchContent,
        nextTest: { ...validBranchContent.nextTest, bridge: 'Bridge sentence.' },
      },
      loss: validBranchContent,
      inconclusive: validBranchContent,
    });
    expect(parsed.success).toBe(true);
  });

  it('defaults insights to [] when omitted', () => {
    const noInsights = {
      analysis: {
        outcome: 'Why It Won',
        summary: 'Lead.',
        conclusion: 'Wrap.',
      },
      nextTest: validBranchContent.nextTest,
    };
    const parsed = nodeBranchesSchema.safeParse({
      win: noInsights,
      loss: noInsights,
      inconclusive: noInsights,
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.win.analysis.insights).toEqual([]);
    }
  });

  it("rejects a branch that's missing nextTest entirely", () => {
    const bad = {
      analysis: validBranchContent.analysis,
      // nextTest missing
    };
    const parsed = nodeBranchesSchema.safeParse({
      win: bad,
      loss: validBranchContent,
      inconclusive: validBranchContent,
    });
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      const paths = parsed.error.issues.map((i) => i.path.join('.'));
      expect(paths).toContain('win.nextTest');
    }
  });

  it('rejects a branch where nextTest.hypothesis is missing', () => {
    const bad = {
      ...validBranchContent,
      nextTest: { testIdea: 'x', rationale: 'y' },
    };
    const parsed = nodeBranchesSchema.safeParse({
      win: bad,
      loss: validBranchContent,
      inconclusive: validBranchContent,
    });
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      const paths = parsed.error.issues.map((i) => i.path.join('.'));
      expect(paths).toContain('win.nextTest.hypothesis');
    }
  });

  it('rejects a branch where analysis.summary is missing', () => {
    const bad = {
      analysis: {
        outcome: 'Why It Won',
        // summary missing
        insights: [],
        conclusion: 'Wrap.',
      },
      nextTest: validBranchContent.nextTest,
    };
    const parsed = nodeBranchesSchema.safeParse({
      win: bad,
      loss: validBranchContent,
      inconclusive: validBranchContent,
    });
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      const paths = parsed.error.issues.map((i) => i.path.join('.'));
      expect(paths).toContain('win.analysis.summary');
    }
  });

  it('passthrough preserves an extra `interpretation` legacy blob if Claude emits one', () => {
    const withLegacy = {
      ...validBranchContent,
      interpretation: 'Some legacy markdown the LLM included anyway.',
    };
    const parsed = nodeBranchesSchema.safeParse({
      win: withLegacy,
      loss: validBranchContent,
      inconclusive: validBranchContent,
    });
    expect(parsed.success).toBe(true);
  });
});
