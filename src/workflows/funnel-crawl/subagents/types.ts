import type { PageSnapshot } from "../types.js";
import type { EcommerceProbe } from "./ecommerce-probe.js";

/** Result of a subagent's structural detector. */
export interface SubagentMatch {
  readonly matched: boolean;
  /** 0..1 — driven by commerce-ACTION signals (see ecommerce-detect.ts). */
  readonly confidence: number;
  readonly signals: readonly string[];
}

export const NO_MATCH: SubagentMatch = {
  matched: false,
  confidence: 0,
  signals: [],
};

/** Context handed to a subagent when building its per-dispatch task prompt. */
export interface SubagentTaskContext {
  readonly url: string;
  readonly failedActions: readonly string[];
  readonly visitedUrls: readonly string[];
  readonly signals: readonly string[];
}

/**
 * A specialized, LLM-powered crawl subagent for one site category.
 *
 * A subagent is NOT a hardcoded recipe: it contributes (1) a structural
 * detector deciding whether its domain applies to the current page, and
 * (2) a domain-specialized system + task prompt. When dispatched, the agent
 * loop (browser tools) reasons through the page within that domain context.
 *
 * The hierarchy is expressed by `specificity`: a more specific subagent
 * (e.g. Shopify, a refinement of ecommerce) wins over a general one when both
 * match. Adding a new category = add one `CrawlSubagent` to the registry.
 */
export interface CrawlSubagent {
  readonly id: string;
  readonly name: string;
  /** Higher = more specific. The dispatcher prefers the most specific match. */
  readonly specificity: number;
  /** Max agent-loop rounds per dispatch (a buy-walk needs more than the generic 3). */
  readonly maxRounds: number;
  /** Hard per-dispatch wall-clock timeout (ms). */
  readonly timeoutMs: number;
  detect(
    probe: EcommerceProbe,
    snapshot: PageSnapshot,
    url: string,
  ): SubagentMatch;
  buildSystemPrompt(): string;
  buildTaskPrompt(ctx: SubagentTaskContext): string;
}
