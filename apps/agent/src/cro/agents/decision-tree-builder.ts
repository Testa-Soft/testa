/**
 * Decision Tree Builder Agent — generates a 3-month strategic decision tree
 * and holistic strategy from selected test ideas using Claude Sonnet.
 *
 * Uses a 2-phase approach to avoid token truncation:
 *   Phase 1: Structure call — tree topology, node metadata, nextNodeId refs (~2K tokens)
 *   Phase 2: Per-node calls (parallel) — rich branch content for each node (~2.5K tokens each)
 *   Phase 3: Assembly — merge structure + branch content into DecisionTreeResult
 */

import type Anthropic from '@anthropic-ai/sdk';
import type { z } from 'zod';
import { MODELS } from '../../config.js';
import { getPrompt } from '../console/prompt-registry.js';
import {
  NODE_BRANCHES_SCHEMA_HINT,
  TREE_STRUCTURE_SCHEMA_HINT,
  type decisionTreePartialSchema,
  nodeBranchesSchema,
  treeStructureSchema,
} from '../roadmap/service.js';
import { generateWithClaude } from '../shared/claude-cro.js';
import {
  type RoadmapPromptInputs,
  buildNodeBranchesPrompt,
  buildRoadmapContext,
  buildTreeStructurePrompt,
} from '../shared/prompts.js';
import {
  type RoadmapValidationIssue,
  validateRoadmapCompleteness,
} from '../shared/roadmap-validator.js';
import type { ImagePart } from '../shared/types.js';

const DEFAULT_MODEL = MODELS.claudeSonnet;
const ROADMAP_PROMPT_NAME = 'roadmap.system';

export type DecisionTreeResult = z.infer<typeof decisionTreePartialSchema>;

export interface BuildProgressCallback {
  (step: string, detail?: string): void;
}

export class DecisionTreeBuilder {
  private readonly anthropic: Anthropic;
  private readonly model: string;

  constructor(anthropic: Anthropic, model = DEFAULT_MODEL) {
    this.anthropic = anthropic;
    this.model = model;
  }

  /**
   * Build a decision tree roadmap from selected test ideas.
   *
   * 2-phase approach:
   *   1. Structure call → tree topology (small output, no branch content)
   *   2. Per-node calls (parallel) → rich branch content for each node
   *   3. Assembly → merge into DecisionTreeResult
   *
   * @param selectedTests - User's selected ("liked") test ideas (prioritized)
   * @param observationsText - Text summary of page observations for context
   * @param businessContext - Business parameters (objective, traffic, etc.)
   * @param allTests - All available test ideas (used to fill roadmap to 6+ nodes)
   * @param onProgress - Optional callback for progress reporting
   */
  async build(
    selectedTests: readonly { readonly name: string; readonly hypothesis: string }[],
    observationsText: string,
    businessContext: {
      readonly objective: string;
      readonly trafficVolume: string;
      readonly monthlyTransactions: string;
      readonly baselineCR: number;
    },
    allTests?: readonly { readonly name: string; readonly hypothesis: string }[],
    onProgress?: BuildProgressCallback,
    /**
     * Optional pre-computed insights + competitive context. When passed,
     * branch interpretations can reference heuristic gaps + competitor
     * positioning when choosing follow-up tests.
     */
    auxContext?: { readonly insights?: unknown; readonly competitive?: unknown },
    /**
     * Curated multimodal screenshots (full pages + key sections). When
     * provided, every phase that generates test-idea content (structure,
     * per-node branches, retries) sees the actual pixels. Empty array =
     * text-only fallback. Pre-loaded once by the caller so we don't pay
     * the manifest-read + sharp-compression cost N times.
     */
    screenshots: readonly ImagePart[] = [],
    /**
     * Ideas the operator explicitly rejected. Surfaced to every roadmap
     * prompt (via buildRoadmapContext) as a hard negative constraint so a
     * regenerated filler can't reintroduce a disliked idea or a close variant.
     */
    dislikedTests?: readonly { readonly name: string; readonly hypothesis: string }[],
  ): Promise<DecisionTreeResult> {
    console.log(
      `[CRO:decision-tree-builder] Building from ${selectedTests.length} liked tests ` +
        `(${allTests?.length ?? 0} total), observationsText=${observationsText.length} chars, ` +
        `screenshots=${screenshots.length}` +
        (auxContext?.insights ? ', +insights' : '') +
        (auxContext?.competitive ? ', +competitive' : ''),
    );
    const start = Date.now();

    const promptInputs: RoadmapPromptInputs = {
      selectedTests,
      allTests,
      dislikedTests,
      objective: businessContext.objective,
      trafficVolume: businessContext.trafficVolume,
      monthlyTransactions: businessContext.monthlyTransactions,
      baselineCR: businessContext.baselineCR,
      observationsText,
      ...(auxContext?.insights !== undefined ? { insights: auxContext.insights } : {}),
      ...(auxContext?.competitive !== undefined ? { competitive: auxContext.competitive } : {}),
    };

    // ── Phase 1: Structure call ──
    onProgress?.('Building decision tree structure');
    console.log(`[CRO:decision-tree-builder] Phase 1: Structure call...`);
    const structureStart = Date.now();

    const structure = await generateWithClaude(this.anthropic, {
      model: this.model,
      geminiModel: MODELS.geminiRoadmap,
      system: getPrompt(ROADMAP_PROMPT_NAME),
      prompt: buildTreeStructurePrompt(promptInputs),
      imageParts: screenshots,
      maxTokens: 4096,
      schema: treeStructureSchema,
      schemaHint: TREE_STRUCTURE_SCHEMA_HINT,
    });

    const nodeCount = structure.decisionTree.nodes.length;
    console.log(
      `[CRO:decision-tree-builder] Phase 1 done in ${Date.now() - structureStart}ms — ` +
        `${nodeCount} nodes`,
    );

    // Build business context text for per-node prompts
    const businessContextText = buildRoadmapContext(promptInputs);

    // ── Phase 2: Per-node branch content calls (parallel) ──
    onProgress?.('Generating node content', `0/${nodeCount}`);
    console.log(`[CRO:decision-tree-builder] Phase 2: ${nodeCount} parallel per-node calls...`);
    const phase2Start = Date.now();

    // Pre-compute the full tree topology (every node's name + hypothesis)
    // so each parallel Phase 2 call can cross-reference siblings rather
    // than writing in isolation. Without this, branches end up duplicating
    // each other's nextTest suggestions and the tree feels fragmented.
    const treeContext = structure.decisionTree.nodes.map((n) => ({
      name: n.name,
      hypothesis: n.hypothesis,
    }));

    let completedNodes = 0;
    const branchResults = await Promise.all(
      structure.decisionTree.nodes.map(async (node) => {
        const nodeStart = Date.now();
        console.log(`[CRO:decision-tree-builder] Node "${node.name}" — starting branch generation`);

        const branches = await generateWithClaude(this.anthropic, {
          // Bumped from Haiku → Sonnet. Phase 2 is the densest creative
          // surface in the whole pipeline (3 outcomes × interpretation +
          // multi-channel recommendation + nextTest per node) and Haiku
          // was producing fragmented, generic prose. Sonnet handles the
          // longer, more cohesive expert-paragraph shape POC posture
          // demands. ~10× the per-call cost vs Haiku, but only N nodes
          // worth of calls per audit.
          model: MODELS.claudeSonnet,
          geminiModel: MODELS.geminiRoadmap,
          system: getPrompt(ROADMAP_PROMPT_NAME),
          prompt: buildNodeBranchesPrompt(
            { name: node.name, hypothesis: node.hypothesis, rationale: node.rationale },
            businessContextText,
            observationsText,
            treeContext,
          ),
          imageParts: screenshots,
          maxTokens: 16384,
          schema: nodeBranchesSchema,
          schemaHint: NODE_BRANCHES_SCHEMA_HINT,
        });

        completedNodes++;
        onProgress?.('Generating node content', `${completedNodes}/${nodeCount}`);
        console.log(
          `[CRO:decision-tree-builder] Node "${node.name}" done in ${Date.now() - nodeStart}ms ` +
            `(${completedNodes}/${nodeCount})`,
        );

        return { nodeId: node.id, branches };
      }),
    );

    console.log(
      `[CRO:decision-tree-builder] Phase 2 done in ${Date.now() - phase2Start}ms — ` +
        `all ${nodeCount} nodes complete`,
    );

    // ── Phase 3: Assembly ──
    const branchMap = new Map(branchResults.map((r) => [r.nodeId, r.branches]));

    const assembledNodes = structure.decisionTree.nodes.map((node) => {
      const branches = branchMap.get(node.id);
      if (!branches) {
        throw new Error(`Missing branch content for node ${node.id} ("${node.name}")`);
      }
      // Synthesize a legacy `interpretation` markdown blob from the new
      // structured fields. Frontends that haven't been updated yet still
      // parse `interpretation` — keeps them rendering correctly during the
      // rollout window. Drop this synthesis once all clients consume the
      // new shape.
      const withLegacyShape = (b: typeof branches.win, nextNodeId: string) => ({
        ...b,
        nextNodeId,
        interpretation: b.interpretation ?? synthesizeInterpretation(b),
      });
      return {
        ...node,
        branches: {
          win: withLegacyShape(branches.win, node.branches.win.nextNodeId),
          loss: withLegacyShape(branches.loss, node.branches.loss.nextNodeId),
          inconclusive: withLegacyShape(
            branches.inconclusive,
            node.branches.inconclusive.nextNodeId,
          ),
        },
      };
    });

    let result: DecisionTreeResult = {
      id: structure.id,
      summary: structure.summary,
      totalRevenueImpact: structure.totalRevenueImpact,
      primaryMetricLabel: structure.primaryMetricLabel,
      primaryMetricValue: structure.primaryMetricValue,
      rpvImprovement: structure.rpvImprovement,
      decisionTree: {
        rootNodeId: structure.decisionTree.rootNodeId,
        nodes: assembledNodes,
      },
      holisticStrategy: structure.holisticStrategy,
    };

    // ── Validation + targeted retry ──
    const validation = validateRoadmapCompleteness(result);

    if (!validation.valid) {
      console.log(
        `[CRO:decision-tree-builder] Validation found ${validation.issues.length} issues — attempting targeted retry`,
      );

      result = await this.retryFailingNodes(
        result,
        validation.issues,
        businessContextText,
        observationsText,
        structure,
        screenshots,
        treeContext,
      );
    }

    const totalMs = Date.now() - start;
    console.log(
      `[CRO:decision-tree-builder] Done in ${totalMs}ms — ` +
        `${nodeCount} nodes with rich branches`,
    );

    return result;
  }

  /**
   * Retry only the specific nodes whose branch interpretations failed validation.
   * Max 1 retry per failing node. Returns an updated result with retried content merged in.
   */
  private async retryFailingNodes(
    result: DecisionTreeResult,
    issues: readonly RoadmapValidationIssue[],
    businessContextText: string,
    observationsText: string,
    structure: z.infer<typeof treeStructureSchema>,
    screenshots: readonly ImagePart[],
    treeContext: readonly { name: string; hypothesis: string }[],
  ): Promise<DecisionTreeResult> {
    // Collect unique node IDs that have branch interpretation issues
    const failingNodeIds = new Set<string>();
    for (const issue of issues) {
      const match = issue.field.match(/^node\[(.+?)\]\.branches\./);
      if (match?.[1]) {
        failingNodeIds.add(match[1]);
      }
    }

    if (failingNodeIds.size === 0) {
      // Only non-branch issues (e.g. holisticStrategy) — log and return as-is
      console.log(
        `[CRO:decision-tree-builder] No branch issues to retry — ${issues.length} non-branch issues remain`,
      );
      return result;
    }

    console.log(
      `[CRO:decision-tree-builder] Retrying ${failingNodeIds.size} nodes: ${[...failingNodeIds].join(', ')}`,
    );

    // Retry each failing node in parallel
    const retryResults = await Promise.all(
      result.decisionTree.nodes
        .filter((node) => failingNodeIds.has(node.id))
        .map(async (node) => {
          const structureNode = structure.decisionTree.nodes.find((n) => n.id === node.id);
          if (!structureNode) return { nodeId: node.id, branches: null };

          try {
            const retryPrompt =
              buildNodeBranchesPrompt(
                { name: node.name, hypothesis: node.hypothesis, rationale: node.rationale },
                businessContextText,
                observationsText,
                treeContext,
              ) +
              `\n\nIMPORTANT: Your previous response was missing required content. ` +
              `EVERY branch (win/loss/inconclusive) MUST contain ALL THREE:\n` +
              `  - "analysis": object with at least one "insights" entry and a non-empty "summary" (40–60 words, written after the insights and distilling them)\n` +
              `  - "recommendation": multi-channel exploitation plan, 250+ words, with the four numbered sections (Email, Paid Ads, On-Site, Post-Purchase)\n` +
              `  - "nextTest": object with non-empty "testIdea", "hypothesis", and "rationale"\n` +
              `The bolded "**Tactic:**" markdown style is allowed ONLY inside \`recommendation\`. Do NOT use numbered "1." / "2." headers inside summary or insights.`;

            const branches = await generateWithClaude(this.anthropic, {
              model: MODELS.claudeSonnet,
              geminiModel: MODELS.geminiRoadmap,
              system: getPrompt(ROADMAP_PROMPT_NAME),
              prompt: retryPrompt,
              imageParts: screenshots,
              maxTokens: 16384,
              schema: nodeBranchesSchema,
              schemaHint: NODE_BRANCHES_SCHEMA_HINT,
            });

            console.log(`[CRO:decision-tree-builder] Retry succeeded for node "${node.name}"`);
            return { nodeId: node.id, branches };
          } catch (err) {
            console.warn(
              `[CRO:decision-tree-builder] Retry failed for node "${node.name}": ` +
                (err instanceof Error ? err.message : String(err)),
            );
            return { nodeId: node.id, branches: null };
          }
        }),
    );

    // Merge retried branches into the result
    const retryMap = new Map(
      retryResults.filter((r) => r.branches !== null).map((r) => [r.nodeId, r.branches!]),
    );

    if (retryMap.size === 0) {
      console.warn(
        `[CRO:decision-tree-builder] All retries failed — proceeding with original content`,
      );
      return result;
    }

    const updatedNodes = result.decisionTree.nodes.map((node) => {
      const retried = retryMap.get(node.id);
      if (!retried) return node;

      const structureNode = structure.decisionTree.nodes.find((n) => n.id === node.id);
      return {
        ...node,
        branches: {
          win: {
            ...retried.win,
            nextNodeId: structureNode?.branches.win.nextNodeId ?? node.branches.win.nextNodeId,
          },
          loss: {
            ...retried.loss,
            nextNodeId: structureNode?.branches.loss.nextNodeId ?? node.branches.loss.nextNodeId,
          },
          inconclusive: {
            ...retried.inconclusive,
            nextNodeId:
              structureNode?.branches.inconclusive.nextNodeId ??
              node.branches.inconclusive.nextNodeId,
          },
        },
      };
    });

    const updatedResult: DecisionTreeResult = {
      ...result,
      decisionTree: { ...result.decisionTree, nodes: updatedNodes },
    };

    // Re-validate after retry
    const revalidation = validateRoadmapCompleteness(updatedResult);
    if (!revalidation.valid) {
      console.warn(
        `[CRO:decision-tree-builder] Post-retry validation still has ${revalidation.issues.length} issues: ` +
          revalidation.issues.map((i) => `${i.field}: ${i.problem}`).join('; '),
      );
    } else {
      console.log(`[CRO:decision-tree-builder] Post-retry validation passed`);
    }

    return updatedResult;
  }
}

/**
 * Render the legacy `interpretation` markdown blob from the new structured
 * `analysis` + `nextTest` shape. Used as a back-compat fallback so
 * frontends that still parse the markdown blob keep rendering correctly
 * during the rollout window. The legacy frontend's `parseInterpretationSections`
 * looks for `1.` / `2.` numbered headers and `**Label:**` lines — we emit
 * exactly that format.
 */
export function synthesizeInterpretation(b: {
  readonly analysis?: {
    readonly outcome: string;
    readonly summary: string;
    readonly insights: readonly { readonly title: string; readonly body: string }[];
    readonly conclusion?: string;
  };
  readonly nextTest?: {
    readonly bridge?: string;
    readonly testIdea: string;
    readonly hypothesis: string;
    readonly rationale: string;
  };
}): string {
  if (!b.analysis && !b.nextTest) return '';

  const parts: string[] = [];

  if (b.analysis) {
    parts.push(`1. ${b.analysis.outcome}`);
    if (b.analysis.summary?.trim()) parts.push(b.analysis.summary.trim());
    for (const insight of b.analysis.insights ?? []) {
      if (insight.title?.trim() && insight.body?.trim()) {
        parts.push(`**${insight.title.trim()}:** ${insight.body.trim()}`);
      }
    }
    if (b.analysis.conclusion?.trim()) {
      parts.push(`**Conclusion:** ${b.analysis.conclusion.trim()}`);
    }
  }

  if (b.nextTest) {
    parts.push(`2. Next Best Test`);
    if (b.nextTest.bridge?.trim()) parts.push(b.nextTest.bridge.trim());
    if (b.nextTest.testIdea?.trim()) {
      parts.push(`**Test Idea:** ${b.nextTest.testIdea.trim()}`);
    }
    if (b.nextTest.hypothesis?.trim()) {
      parts.push(`**Hypothesis:** ${b.nextTest.hypothesis.trim()}`);
    }
    if (b.nextTest.rationale?.trim()) {
      parts.push(`**Why this makes sense:** ${b.nextTest.rationale.trim()}`);
    }
  }

  return parts.join('\n\n');
}
