import { describe, expect, it } from 'vitest';
import type { DecisionTreeResult } from '../../../src/cro/agents/decision-tree-builder.js';
import { validateRoadmapCompleteness } from '../../../src/cro/shared/roadmap-validator.js';

/**
 * Build a minimal-but-complete DecisionTreeResult that should pass
 * validation. Tests then mutate one field to assert the validator
 * catches the specific failure.
 */
function makeValidResult(): DecisionTreeResult {
  const validBranch = {
    nextNodeId: '',
    analysis: {
      outcome: 'Why It Won',
      summary: 'Lead paragraph explaining why this outcome occurred.',
      insights: [
        { title: 'Anchoring Psychology', body: 'Body for insight one.' },
        { title: 'Trust Restoration', body: 'Body for insight two.' },
      ],
      conclusion: 'The core takeaway in one or two sentences.',
    },
    nextTest: {
      bridge: 'Bridge sentence connecting analysis to next test.',
      testIdea: 'Show Plan Preview Before Email Capture',
      hypothesis: 'If we show preview before email, abandonment drops by 40%.',
      rationale: 'Previews build trust before requesting contact information.',
    },
  };

  return {
    id: 'rmp_test',
    summary: 'summary',
    totalRevenueImpact: 'EUR 100K',
    rpvImprovement: '+12%',
    decisionTree: {
      rootNodeId: 'test-1',
      nodes: [
        {
          id: 'test-1',
          name: 'Transparent Pricing',
          hypothesis: 'If we show tiered pricing, AOV rises 20%.',
          impactScore: 90,
          rationale: 'Anchoring psychology applies at checkout.',
          estimatedConversionUplift: '+8%',
          estimatedRevenueImpact: 'EUR 50K',
          branches: {
            win: { ...validBranch },
            loss: { ...validBranch, analysis: { ...validBranch.analysis, outcome: 'Why It Lost' } },
            inconclusive: {
              ...validBranch,
              analysis: { ...validBranch.analysis, outcome: 'Why It Was Inconclusive' },
            },
          },
        },
      ],
    },
    holisticStrategy: [
      { id: '1', channel: 'Paid Ads', recommendation: 'Run lookalike audiences.' },
      { id: '2', channel: 'Email', recommendation: 'Trigger post-checkout sequences.' },
      { id: '3', channel: 'Retention', recommendation: 'Day-30 cancellation offer.' },
    ],
  } as unknown as DecisionTreeResult;
}

describe('validateRoadmapCompleteness', () => {
  it('passes a complete result with structured branches', () => {
    const result = validateRoadmapCompleteness(makeValidResult());
    expect(result.valid).toBe(true);
    expect(result.issues).toHaveLength(0);
  });

  it('passes when analysis.conclusion is absent — the field was retired', () => {
    // `summary` now carries the takeaway, so the model is no longer asked for a
    // conclusion. Re-adding a presence check here would fail every newly
    // generated branch and trigger a pointless retry.
    const r = makeValidResult();
    for (const branch of Object.values(r.decisionTree.nodes[0]!.branches)) {
      delete (branch as { analysis?: { conclusion?: string } }).analysis?.conclusion;
    }

    const result = validateRoadmapCompleteness(r);
    expect(result.valid).toBe(true);
    expect(result.issues).toHaveLength(0);
  });

  it('flags a missing analysis object', () => {
    const r = makeValidResult();
    // @ts-expect-error — intentionally invalid shape
    r.decisionTree.nodes[0]!.branches.win.analysis = undefined;

    const result = validateRoadmapCompleteness(r);
    expect(result.valid).toBe(false);
    expect(result.issues).toContainEqual({
      field: 'node[test-1].branches.win.analysis',
      problem: 'Missing analysis object',
    });
  });

  it('flags an empty analysis.summary', () => {
    const r = makeValidResult();
    // @ts-expect-error — testing runtime guard
    r.decisionTree.nodes[0]!.branches.win.analysis.summary = '   ';

    const result = validateRoadmapCompleteness(r);
    expect(result.valid).toBe(false);
    expect(result.issues).toContainEqual({
      field: 'node[test-1].branches.win.analysis.summary',
      problem: 'Empty analysis.summary',
    });
  });

  it('flags zero insights', () => {
    const r = makeValidResult();
    // @ts-expect-error — testing runtime guard
    r.decisionTree.nodes[0]!.branches.win.analysis.insights = [];

    const result = validateRoadmapCompleteness(r);
    expect(result.valid).toBe(false);
    expect(result.issues).toContainEqual({
      field: 'node[test-1].branches.win.analysis.insights',
      problem: 'analysis.insights must contain at least one entry',
    });
  });

  it('flags missing nextTest', () => {
    const r = makeValidResult();
    // @ts-expect-error — intentionally invalid shape
    r.decisionTree.nodes[0]!.branches.loss.nextTest = undefined;

    const result = validateRoadmapCompleteness(r);
    expect(result.valid).toBe(false);
    expect(result.issues).toContainEqual({
      field: 'node[test-1].branches.loss.nextTest',
      problem: 'Missing nextTest object',
    });
  });

  it('flags empty nextTest.testIdea / hypothesis / rationale individually', () => {
    const r = makeValidResult();
    // @ts-expect-error — testing runtime guard
    r.decisionTree.nodes[0]!.branches.win.nextTest.testIdea = '';
    // @ts-expect-error
    r.decisionTree.nodes[0]!.branches.win.nextTest.hypothesis = '';
    // @ts-expect-error
    r.decisionTree.nodes[0]!.branches.win.nextTest.rationale = '';

    const result = validateRoadmapCompleteness(r);
    expect(result.valid).toBe(false);

    const fields = result.issues.map((i) => i.field);
    expect(fields).toContain('node[test-1].branches.win.nextTest.testIdea');
    expect(fields).toContain('node[test-1].branches.win.nextTest.hypothesis');
    expect(fields).toContain('node[test-1].branches.win.nextTest.rationale');
  });

  it('preserves the node-id pattern that retryFailingNodes regex relies on', () => {
    const r = makeValidResult();
    // @ts-expect-error
    r.decisionTree.nodes[0]!.branches.inconclusive.nextTest = undefined;

    const result = validateRoadmapCompleteness(r);
    expect(result.valid).toBe(false);

    // retryFailingNodes parses /^node\[(.+?)\]\.branches\./ — the issue
    // field must match that exact prefix so the retry can scope correctly.
    const issue = result.issues.find((i) =>
      i.field.startsWith('node[test-1].branches.inconclusive.'),
    );
    expect(issue).toBeDefined();
    const match = issue!.field.match(/^node\[(.+?)\]\.branches\./);
    expect(match?.[1]).toBe('test-1');
  });

  it('still catches holisticStrategy issues alongside branch issues', () => {
    const r = makeValidResult();
    // @ts-expect-error
    r.holisticStrategy = [];

    const result = validateRoadmapCompleteness(r);
    expect(result.valid).toBe(false);
    expect(result.issues).toContainEqual({
      field: 'holisticStrategy',
      problem: 'Expected >= 3 items, got 0',
    });
  });
});
