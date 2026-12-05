/**
 * Roadmap completeness validator — checks that all required content
 * is present before webhook delivery.
 *
 * Pure function, no side effects. Returns a structured report of what's missing.
 */

import type { DecisionTreeResult } from '../agents/decision-tree-builder.js';

export interface RoadmapValidationIssue {
  readonly field: string;
  readonly problem: string;
}

export interface RoadmapValidationResult {
  readonly valid: boolean;
  readonly issues: readonly RoadmapValidationIssue[];
}

const OUTCOME_KEYS = ['win', 'loss', 'inconclusive'] as const;

/**
 * Validate a fully assembled decision tree result for completeness.
 *
 * Checks:
 * 1. holisticStrategy has >= 3 items, each with non-empty channel + recommendation
 * 2. Every node has non-empty name, hypothesis, rationale, estimatedConversionUplift, estimatedRevenueImpact
 * 3. Every branch (win/loss/inconclusive) has structured `analysis` + `nextTest` with all required fields populated
 *
 * Field-path conventions (used by `decision-tree-builder.ts:retryFailingNodes`
 * to scope retries to specific failing nodes):
 *   `node[<id>].branches.<outcome>.analysis.<field>`
 *   `node[<id>].branches.<outcome>.nextTest.<field>`
 */
export function validateRoadmapCompleteness(result: DecisionTreeResult): RoadmapValidationResult {
  const issues: RoadmapValidationIssue[] = [];

  // 1. Holistic strategy
  if (!result.holisticStrategy || result.holisticStrategy.length < 3) {
    issues.push({
      field: 'holisticStrategy',
      problem: `Expected >= 3 items, got ${result.holisticStrategy?.length ?? 0}`,
    });
  } else {
    for (const item of result.holisticStrategy) {
      if (!item.channel?.trim()) {
        issues.push({
          field: `holisticStrategy[${item.id}].channel`,
          problem: 'Empty channel',
        });
      }
      if (!item.recommendation?.trim()) {
        issues.push({
          field: `holisticStrategy[${item.id}].recommendation`,
          problem: 'Empty recommendation',
        });
      }
    }
  }

  // 2-4. Per-node checks
  for (const node of result.decisionTree.nodes) {
    const prefix = `node[${node.id}]`;

    // Node metadata
    if (!node.name?.trim()) {
      issues.push({ field: `${prefix}.name`, problem: 'Empty name' });
    }
    if (!node.hypothesis?.trim()) {
      issues.push({ field: `${prefix}.hypothesis`, problem: 'Empty hypothesis' });
    }
    if (!node.rationale?.trim()) {
      issues.push({ field: `${prefix}.rationale`, problem: 'Empty rationale' });
    }
    if (!node.estimatedConversionUplift?.trim()) {
      issues.push({
        field: `${prefix}.estimatedConversionUplift`,
        problem: 'Empty estimatedConversionUplift',
      });
    }
    if (!node.estimatedRevenueImpact?.trim()) {
      issues.push({
        field: `${prefix}.estimatedRevenueImpact`,
        problem: 'Empty estimatedRevenueImpact',
      });
    }

    // Branch content — structured shape (analysis + nextTest).
    // Empty/missing field paths are precise so retryFailingNodes can target
    // exactly the nodes that need a re-run.
    for (const outcome of OUTCOME_KEYS) {
      const branch = node.branches[outcome];
      const branchField = `${prefix}.branches.${outcome}`;

      if (!branch.analysis) {
        issues.push({
          field: `${branchField}.analysis`,
          problem: 'Missing analysis object',
        });
      } else {
        if (!branch.analysis.summary?.trim()) {
          issues.push({
            field: `${branchField}.analysis.summary`,
            problem: 'Empty analysis.summary',
          });
        }
        // `analysis.conclusion` is intentionally NOT validated — it was retired
        // once `summary` became the short takeaway. Requiring it here would fail
        // every newly generated branch and trigger a pointless retry.
        if (!branch.analysis.insights || branch.analysis.insights.length === 0) {
          issues.push({
            field: `${branchField}.analysis.insights`,
            problem: 'analysis.insights must contain at least one entry',
          });
        }
      }

      if (!branch.nextTest) {
        issues.push({
          field: `${branchField}.nextTest`,
          problem: 'Missing nextTest object',
        });
      } else {
        if (!branch.nextTest.testIdea?.trim()) {
          issues.push({
            field: `${branchField}.nextTest.testIdea`,
            problem: 'Empty nextTest.testIdea',
          });
        }
        if (!branch.nextTest.hypothesis?.trim()) {
          issues.push({
            field: `${branchField}.nextTest.hypothesis`,
            problem: 'Empty nextTest.hypothesis',
          });
        }
        if (!branch.nextTest.rationale?.trim()) {
          issues.push({
            field: `${branchField}.nextTest.rationale`,
            problem: 'Empty nextTest.rationale',
          });
        }
      }
    }
  }

  return {
    valid: issues.length === 0,
    issues,
  };
}
