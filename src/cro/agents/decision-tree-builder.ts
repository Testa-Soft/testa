/**
 * Decision Tree Builder Agent — generates a 3-month strategic decision tree
 * and holistic strategy from selected test ideas using Claude Sonnet.
 *
 * Called during roadmap generation with the user's selected ("liked") tests.
 */

import type Anthropic from "@anthropic-ai/sdk";
import type { z } from "zod";
import { generateWithClaude } from "../shared/claude-cro.js";
import { buildDecisionTreePrompt, type RoadmapPromptInputs } from "../shared/prompts.js";
import {
  decisionTreePartialSchema,
  DECISION_TREE_SCHEMA_HINT,
} from "../roadmap/service.js";

const DEFAULT_MODEL = "claude-sonnet-4-5-20250929";
const ROADMAP_SYSTEM = `You are a world-class CRO Strategist and Business Consultant. You specialize in A/B testing roadmaps, conversion optimization, competitive analysis, and business growth strategy. Respond with structured JSON only.`;

export type DecisionTreeResult = z.infer<typeof decisionTreePartialSchema>;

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
   * @param selectedTests - User's selected ("liked") test ideas (prioritized)
   * @param observationsText - Text summary of page observations for context
   * @param businessContext - Business parameters (objective, traffic, etc.)
   * @param allTests - All available test ideas (used to fill roadmap to 6+ nodes)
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
  ): Promise<DecisionTreeResult> {
    console.log(
      `[CRO:decision-tree-builder] Building from ${selectedTests.length} liked tests ` +
        `(${allTests?.length ?? 0} total), observationsText=${observationsText.length} chars`,
    );
    const start = Date.now();

    const promptInputs: RoadmapPromptInputs = {
      selectedTests,
      allTests,
      objective: businessContext.objective,
      trafficVolume: businessContext.trafficVolume,
      monthlyTransactions: businessContext.monthlyTransactions,
      baselineCR: businessContext.baselineCR,
      observationsText,
    };

    const result = await generateWithClaude(this.anthropic, {
      model: this.model,
      system: ROADMAP_SYSTEM,
      prompt: buildDecisionTreePrompt(promptInputs),
      imageParts: [],
      maxTokens: 6144,
      schema: decisionTreePartialSchema,
      schemaHint: DECISION_TREE_SCHEMA_HINT,
    });

    console.log(
      `[CRO:decision-tree-builder] Done in ${Date.now() - start}ms — ` +
        `nodes=${result.decisionTree?.nodes?.length ?? 0}`,
    );

    return result;
  }
}
