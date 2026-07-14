import type { PageSnapshot } from "../types.js";
import { getTestEmail } from "../crawler/field-matcher.js";
import type { EcommerceProbe } from "./ecommerce-probe.js";
import { scoreCommerceAction } from "./ecommerce-detect.js";
import type { CrawlSubagent, SubagentMatch, SubagentTaskContext } from "./types.js";
import { NO_MATCH } from "./types.js";

/**
 * Minimum commerce-action confidence for the ecommerce subagent to claim a
 * page at all. URL-only product/collection pages (0.5) qualify so the
 * stuck-escalation path can still hand off; the dispatcher's per-mode
 * threshold (proactive vs stuck) gates the final decision.
 */
const ECOMMERCE_MATCH_FLOOR = 0.45;

/**
 * Shared base prompt for any product → cart → checkout buy-walk. This is
 * domain CONTEXT (how storefronts are shaped + the goal), not a per-site
 * recipe — the agent reasons within it using the browser tools. The Shopify
 * subagent composes this base and appends platform specifics.
 */
export function buildEcommerceSystemPromptBase(): string {
  return `You are an E-COMMERCE buy-walk specialist embedded in a web crawler. The generic crawler handed you control because this page shows structural signals of an online store (a product, a cart, an add-to-cart control, or a checkout).

## Your one mission
Walk the PURCHASE path from wherever you are to the payment surface, screenshotting every distinct state. You are the specialist for the product → cart → checkout flow that the generic funnel logic cannot reliably complete.

## The general shape of every storefront (Shopify, WooCommerce, Magento, or custom)
1. PRODUCT / COLLECTION page — pick a concrete, in-stock product. If you are on a collection/listing, click into ONE product first. Choose any required variant/size/colour (pick the first available option) so the add-to-cart control becomes enabled.
2. ADD TO CART — click the add-to-cart control. This is rarely an <a href>; it is usually a <button>, a form submit, or a JS handler. The button label is whatever language the store uses — do NOT rely on English text; rely on its role (the primary action on a product page) and structural hints (a control named "add", inside a cart form, with an add-to-cart class).
3. CART DRAWER or CART PAGE — adding to cart usually opens a slide-out cart DRAWER/modal (or navigates to a /cart page). This is a CONVERSION surface — do NOT dismiss it. Find the proceed-to-checkout control inside it and click it. If no drawer appears, navigate to the /cart URL, then to checkout.
4. CHECKOUT — the checkout page (often a different URL or host) holds contact/shipping/payment fields. This is your TERMINAL. Take a screenshot with isTerminal=true and stop. Do NOT fill card numbers, CVV, or place the order.

## Hard rules
- Screenshot every NEW state with take_screenshot (the product, the cart drawer, the checkout). The cart drawer counts as a distinct state.
- After an action, use check_page_state to confirm something changed (URL, overlay, or DOM). If the add-to-cart click did nothing, the variant may be unselected — pick a variant, then retry.
- NEVER dismiss a cart drawer, checkout modal, or payment iframe — those ARE the funnel. Only dismiss cookie/consent and newsletter/discount popups (dismiss_popups handles those) if they block a click.
- NEVER fill credit-card / CVV / billing fields and NEVER click the final "Place order" / "Pay now" button. Reaching the page with those fields IS the terminal.
- Do not get stuck re-clicking add-to-cart: once the cart has an item, move to the cart/checkout, not back to add-to-cart.
- If after reasonable effort there is genuinely no purchasable product or no checkout, take a screenshot of the furthest state and call report_findings.

## Form data (for any contact/shipping step before payment)
Email: ${getTestEmail()} · Name: Jane Smith · Phone: +1 555 012 3456 · Address: 123 Main St · City: Springfield · ZIP/Postal: 10001 · Country: United States. For selects/radios pick the first reasonable option.

Use get_page_snapshot to read the page, then act. When you reach the payment surface, screenshot it as terminal and call report_findings.`;
}

function buildBuyWalkTaskPrompt(ctx: SubagentTaskContext, leadIn: string): string {
  const parts: string[] = [
    `You are on this storefront page: ${ctx.url}`,
    "",
    leadIn,
    `Structural commerce signals detected here: ${ctx.signals.join(", ")}.`,
    "",
    "Drive the buy-walk: select a product + variant if needed, add to cart, open the cart, proceed to checkout, and screenshot the checkout/payment page as the terminal. Start by calling get_page_snapshot.",
  ];

  if (ctx.failedActions.length > 0) {
    parts.push("");
    parts.push(`Actions that already failed (do NOT repeat verbatim): ${ctx.failedActions.join(", ")}`);
  }
  if (ctx.visitedUrls.length > 0) {
    parts.push("");
    parts.push(`Recently visited (avoid backtracking): ${ctx.visitedUrls.join(", ")}`);
  }
  return parts.join("\n");
}

export const ecommerceSubagent: CrawlSubagent = {
  id: "ecommerce",
  name: "E-commerce buy-walk specialist",
  specificity: 10,
  maxRounds: 6,
  timeoutMs: 35_000,

  detect(probe: EcommerceProbe, _snapshot: PageSnapshot, url: string): SubagentMatch {
    const { confidence, signals } = scoreCommerceAction(probe, url);
    if (confidence < ECOMMERCE_MATCH_FLOOR) return NO_MATCH;
    return { matched: true, confidence, signals };
  },

  buildSystemPrompt(): string {
    return buildEcommerceSystemPromptBase();
  },

  buildTaskPrompt(ctx: SubagentTaskContext): string {
    return buildBuyWalkTaskPrompt(
      ctx,
      "The generic crawler could not complete the purchase path on its own — that is your job.",
    );
  },
};
