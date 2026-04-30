/**
 * Roadmap completeness validator — checks that all required content
 * is present before webhook delivery.
 *
 * Pure function, no side effects. Returns a structured report of what's missing.
 */

import type { DecisionTreeResult } from "../agents/decision-tree-builder.js";

export interface RoadmapValidationIssue {
  readonly field: string;
  readonly problem: string;
}

export interface RoadmapValidationResult {
  readonly valid: boolean;
  readonly issues: readonly RoadmapValidationIssue[];
}

const OUTCOME_KEYS = ["win", "loss", "inconclusive"] as const;

/**
 * Check that interpretation contains the "2. Next Best Test" section
 * with at least one "**Test Idea:**" line — mirrors the frontend's
 * `parseInterpretationSections` parsing logic.
 */
function hasNextBestTestSection(interpretation: string): boolean {
  const hasHeader = /2\.\s*Next Best Test/i.test(interpretation);
  const hasTestIdea = /\*\*Test Idea:\*\*/i.test(interpretation);
  return hasHeader && hasTestIdea;
}

/**
 * Validate a fully assembled decision tree result for completeness.
 *
 * Checks:
 * 1. holisticStrategy has >= 3 items, each with non-empty channel + recommendation
 * 2. Every node has non-empty name, hypothesis, rationale, estimatedConversionUplift, estimatedRevenueImpact
 * 3. Every branch (win/loss/inconclusive) has non-empty interpretation
 * 4. Every interpretation contains "2. Next Best Test" section + "**Test Idea:**"
 */
export function validateRoadmapCompleteness(
  result: DecisionTreeResult,
): RoadmapValidationResult {
  const issues: RoadmapValidationIssue[] = [];

  // 1. Holistic strategy
  if (!result.holisticStrategy || result.holisticStrategy.length < 3) {
    issues.push({
      field: "holisticStrategy",
      problem: `Expected >= 3 items, got ${result.holisticStrategy?.length ?? 0}`,
    });
  } else {
    for (const item of result.holisticStrategy) {
      if (!item.channel?.trim()) {
        issues.push({
          field: `holisticStrategy[${item.id}].channel`,
          problem: "Empty channel",
        });
      }
      if (!item.recommendation?.trim()) {
        issues.push({
          field: `holisticStrategy[${item.id}].recommendation`,
          problem: "Empty recommendation",
        });
      }
    }
  }

  // 2-4. Per-node checks
  for (const node of result.decisionTree.nodes) {
    const prefix = `node[${node.id}]`;

    // Node metadata
    if (!node.name?.trim()) {
      issues.push({ field: `${prefix}.name`, problem: "Empty name" });
    }
    if (!node.hypothesis?.trim()) {
      issues.push({ field: `${prefix}.hypothesis`, problem: "Empty hypothesis" });
    }
    if (!node.rationale?.trim()) {
      issues.push({ field: `${prefix}.rationale`, problem: "Empty rationale" });
    }
    if (!node.estimatedConversionUplift?.trim()) {
      issues.push({ field: `${prefix}.estimatedConversionUplift`, problem: "Empty estimatedConversionUplift" });
    }
    if (!node.estimatedRevenueImpact?.trim()) {
      issues.push({ field: `${prefix}.estimatedRevenueImpact`, problem: "Empty estimatedRevenueImpact" });
    }

    // Branch content
    for (const outcome of OUTCOME_KEYS) {
      const branch = node.branches[outcome];
      const branchField = `${prefix}.branches.${outcome}`;

      if (!branch.interpretation?.trim()) {
        issues.push({
          field: `${branchField}.interpretation`,
          problem: "Empty interpretation",
        });
      } else if (!hasNextBestTestSection(branch.interpretation)) {
        issues.push({
          field: `${branchField}.interpretation`,
          problem: "Missing '2. Next Best Test' section or '**Test Idea:**' line",
        });
      }
    }
  }

  return {
    valid: issues.length === 0,
    issues,
  };
}
