import type { PageSnapshot } from "../types.js";
import type { EcommerceProbe } from "./ecommerce-probe.js";
import { ecommerceSubagent } from "./ecommerce-subagent.js";
import { shopifySubagent } from "./shopify-subagent.js";
import type { CrawlSubagent, SubagentMatch } from "./types.js";

/**
 * The subagent registry. Order is irrelevant — selection is by specificity
 * then confidence. To add a new category (e.g. a SaaS-trial or marketplace
 * subagent), implement `CrawlSubagent` and append it here.
 *
 * Hierarchy today: Shopify (specificity 20) refines the generic e-commerce
 * subagent (specificity 10).
 */
export const SUBAGENTS: readonly CrawlSubagent[] = [
  ecommerceSubagent,
  shopifySubagent,
];

export interface SubagentSelection {
  readonly subagent: CrawlSubagent;
  readonly match: SubagentMatch;
}

/**
 * Pick the best subagent for the current page, or null if none matches.
 *
 * Preference: most SPECIFIC matched subagent first (Shopify over generic
 * ecommerce); ties broken by detector confidence. This is the "core decides
 * WHICH subagent to dispatch based on what it sees" step — structural signals
 * only, never the domain name.
 */
export function selectSubagent(
  probe: EcommerceProbe,
  snapshot: PageSnapshot,
  url: string,
): SubagentSelection | null {
  let best: SubagentSelection | null = null;
  for (const subagent of SUBAGENTS) {
    const match = subagent.detect(probe, snapshot, url);
    if (!match.matched) continue;
    if (
      best === null ||
      subagent.specificity > best.subagent.specificity ||
      (subagent.specificity === best.subagent.specificity &&
        match.confidence > best.match.confidence)
    ) {
      best = { subagent, match };
    }
  }
  return best;
}
