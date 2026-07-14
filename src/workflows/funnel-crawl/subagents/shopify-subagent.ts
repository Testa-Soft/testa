import type { PageSnapshot } from "../types.js";
import type { EcommerceProbe } from "./ecommerce-probe.js";
import { scoreCommerceAction } from "./ecommerce-detect.js";
import {
  buildEcommerceSystemPromptBase,
  ecommerceSubagent,
} from "./ecommerce-subagent.js";
import type { CrawlSubagent, SubagentMatch, SubagentTaskContext } from "./types.js";
import { NO_MATCH } from "./types.js";

/**
 * Same commerce-action floor as the generic ecommerce subagent — Shopify is a
 * refinement, not a looser gate. It only WINS over ecommerce (higher
 * specificity) when the platform is actually Shopify; the action confidence is
 * computed identically, so a Shopify-themed quiz/landing page (platform present
 * but no commerce action) still scores below the floor and is never claimed.
 */
const SHOPIFY_MATCH_FLOOR = 0.45;

const SHOPIFY_ADDENDUM = `

## Shopify-specific knowledge (this store is on Shopify)
- ADD TO CART is canonically a control named "add" inside a \`form[action*="/cart/add"]\`. The visible label is localized (any language) — target it by that structural role, not its text.
- Adding to cart almost always opens a CART DRAWER (a slide-out panel), not a full page. Look for the proceed/checkout control INSIDE that drawer. If you don't see a drawer, navigate directly to \`/cart\`.
- The CHECKOUT lives at a tokenized URL: \`/checkouts/cn/<token>\` (or \`/checkouts/c/<token>\`), frequently with a locale suffix like \`/lt-lt\`. Landing on ANY \`/checkouts/...\` URL means you have reached the checkout — screenshot it with isTerminal=true and stop.
- The cart page's checkout control may submit a form (\`name="checkout"\`) rather than navigate a link — clicking it is correct either way.
- Shopify card fields render inside a cross-origin payment iframe (no DOM fields you can see). Do NOT wait for visible card inputs; the \`/checkouts/\` page itself IS the terminal.`;

export const shopifySubagent: CrawlSubagent = {
  id: "shopify",
  name: "Shopify buy-walk specialist",
  specificity: 20,
  maxRounds: 7,
  timeoutMs: 40_000,

  detect(probe: EcommerceProbe, _snapshot: PageSnapshot, url: string): SubagentMatch {
    if (probe.platform !== "shopify") return NO_MATCH;
    const { confidence, signals } = scoreCommerceAction(probe, url);
    if (confidence < SHOPIFY_MATCH_FLOOR) return NO_MATCH;
    return { matched: true, confidence, signals };
  },

  buildSystemPrompt(): string {
    return buildEcommerceSystemPromptBase() + SHOPIFY_ADDENDUM;
  },

  buildTaskPrompt(ctx: SubagentTaskContext): string {
    // Reuse the ecommerce task framing, but name the platform so the agent
    // anchors on the Shopify specifics in its system prompt.
    return ecommerceSubagent
      .buildTaskPrompt(ctx)
      .replace(
        "Start by calling get_page_snapshot.",
        "This is a Shopify storefront — expect a cart drawer after add-to-cart and a /checkouts/<token> checkout URL. Start by calling get_page_snapshot.",
      );
  },
};
