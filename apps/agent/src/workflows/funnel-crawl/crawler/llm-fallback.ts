import { createHash } from "node:crypto";
import { z } from "zod";
import type { ClaudeClient, RoundCompleteEvent } from "../../../ai/claude-client.js";
import type { PageSnapshot } from "../types.js";
import type { PlannedAction } from "./action-recipes.js";
import type { CrawlerLogger } from "../types.js";
import type { Mode } from "../mode/types.js";
import { getTestEmail } from "./field-matcher.js";

// ─── In-memory LLM analysis cache ───

interface CachedResponse {
  readonly actions: readonly PlannedAction[];
  readonly isTerminal: boolean;
  readonly pageType: string;
  readonly reasoning: string;
}

const analysisCache = new Map<string, CachedResponse>();

function buildCacheKey(snapshot: PageSnapshot): string {
  const parts = [
    snapshot.headings.slice(0, 10).join("|"),
    snapshot.bodyText.slice(0, 400),
    snapshot.elements
      .slice(0, 40)
      .map((e) => `${e.tag}:${e.text.slice(0, 30)}`)
      .join("|"),
  ];
  return createHash("sha256").update(parts.join("|||")).digest("hex");
}

/** Coerce null → undefined (LLMs often return null for omitted fields). */
const nullToUndefined = <T>(v: T | null | undefined): T | undefined =>
  v ?? undefined;

const LlmActionSchema = z.object({
  type: z.enum(["click", "fill"]),
  selector: z.string(),
  label: z.string().nullish().transform((v) => v ?? ""),
  value: z.string().nullish().transform(nullToUndefined),
  fillType: z
    .enum(["text", "email", "select", "checkbox", "radio", "click"])
    .nullish()
    .transform(nullToUndefined),
});

const LlmFallbackResponseSchema = z.object({
  actions: z.array(LlmActionSchema),
  pageType: z.string(),
  isTerminal: z.boolean(),
  reasoning: z.string(),
});

export type LlmFallbackResponse = z.infer<typeof LlmFallbackResponseSchema>;

// ─── Context-specific system prompts (adapted from testa-funnel-crawler) ───

const RESPONSE_FORMAT = `You must return a JSON object with:
- actions: array of {type, selector, label, value?, fillType?} actions to take
- pageType: what kind of page this is (quiz, form, landing, pricing, checkout, other)
- isTerminal: true if this is a payment/checkout page (no further navigation needed)
- reasoning: brief explanation of your analysis`;

function buildFunnelPrompt(): string {
  return `You analyze web pages in online funnels. Your PRIMARY OBJECTIVE is to move FORWARD through the funnel as fast as possible, screenshotting every distinct page state.

Action kinds (ordered by preference):
1. "fill" — Form field to fill. Text inputs, dropdowns, checkboxes, consent toggles.
   For consent/agreement elements, use fillType "click".
   NOTE: Consent checkboxes are often styled as BUTTONS (not native inputs).

2. "click" — Click to move forward. THE DEFAULT. Use for:
   - Quiz answers: pick the FIRST reasonable option and click it
   - CTA buttons: Continue, Next, Get Started, Buy Now, Add to Cart, Subscribe
   - When a page needs BOTH selecting an option AND clicking Continue/Next, return BOTH as separate click actions (option first, then button).

**TWO-CLICK RULE for quiz/survey/onboarding pages (CRITICAL):**
If the page shows option buttons (radio-styled, checkbox-styled, or plain buttons) AND a "Next"/"Continue"/"Submit" button is visible anywhere on the page, you MUST return TWO actions in this order:
  (1) click the selected option
  (2) click the Next/Continue/Submit button
Even if the page LOOKS like it should auto-advance after selection, IT USUALLY DOES NOT. Returning only the option click typically wastes the iteration. Always pair them.

If no Next/Continue/Submit button is visible, then ONE click on the option is correct (single-select with auto-advance).

NEVER use "branch" or "advance" — only "click" and "fill".

Fill data:
- Height: "5" feet "8" inches or "172" cm
- Current weight: "180" lbs / "82" kg (NEVER 0)
- Target weight: "150" lbs / "68" kg
- Age: "28", Email: "${getTestEmail()}", Name: "Jane Smith", Phone: "+15550123456"
- firstName: "Jane", lastName: "Smith"
- For any numeric field, use a realistic non-zero value

RULES:
1. Fill actions come first, then click.
2. Consent toggles / terms checkboxes → fill with fillType "click", BEFORE final click.
3. Use exact CSS selectors from the snapshot. NEVER invent selectors.
4. Loading/spinner/progress pages ("calculating", "preparing", "analyzing") → pageType="loading", isTerminal=false, EMPTY actions.
5. On funnel pages (quiz, form, checkout, results): IGNORE header/footer nav entirely.
6. Terminal (isTerminal=true): order confirmation, thank-you, actual payment forms with card fields, dedicated registration/login pages.
   Do NOT fill or submit registration or login forms.
   Pages with "Buy Now"/"Subscribe"/"Add to Cart" are NOT terminal — click them.
   **NEVER mark a landing/start page as terminal just because previous clicks failed.** A page that has the funnel-entry CTA (Male/Female, Start quiz, Get started, etc.) is the BEGINNING of the funnel. If your clicks didn't visibly advance the page, try a DIFFERENT selector or selector strategy — DO NOT give up by returning isTerminal=true.
7. If nothing meaningful to click and page shows final content → isTerminal=true, empty actions.
8. Return at most 5 actions.
9. IMPORTANT: If there is a text input field, you MUST fill it before clicking Continue/Submit.

${RESPONSE_FORMAT}`;
}

function buildLandingPrompt(): string {
  return `You analyze web pages to help a crawler screenshot every distinct page.

Your PRIMARY OBJECTIVE: identify the main CTA or distinct navigable sections on this page and return click actions so the crawler can explore them.

Action kinds:
1. "fill" — Form field (text, select, checkbox, consent). Use fillType "click" for toggles/consent.
2. "click" — Click a CTA, navigation link, or product category to advance.

NEVER use "branch" or "advance" — only "click" and "fill".

What to click:
- Primary CTA buttons ("Get Started", "Take the Quiz", "Shop Now", "Learn More")
- Product category links ("Men", "Women", "Electronics", "Supplements")
- Distinct service/feature pages ("For Business", "For Personal")
- "Register" / "Sign up" links
- Use selectors from the "links" section when available (they have resolved hrefs for reliable navigation)

What to IGNORE (never click):
- Social media links, language selectors, login links (NOT register)
- FAQ, blog, terms, privacy, help/support, footer links
- Links to the same page (anchors, hashes)

Fill data:
- Email: "${getTestEmail()}", Name: "Jane Smith", Phone: "+15550123456"

RULES:
1. Use exact CSS selectors from the snapshot. NEVER invent selectors.
2. If nothing meaningful to click → isTerminal=true, empty actions.
3. Loading/spinner pages → pageType="loading", isTerminal=false, empty actions.
4. Pages with "Buy Now"/"Subscribe"/"Add to Cart" are NOT terminal — click them.
5. Actual payment forms (credit card fields, Stripe embed) → isTerminal=true.
6. Return at most 5 actions.

${RESPONSE_FORMAT}`;
}

function buildCheckoutPrompt(): string {
  return `You analyze checkout and payment pages.

RULES:
1. If the page has credit card fields, Stripe/PayPal embed, or a payment form → isTerminal=true, empty actions.
2. If the page has a "Buy Now"/"Subscribe"/"Complete Purchase" button but NO payment fields yet → it is NOT terminal. Return a click action for the button.
3. Order confirmation / thank-you pages → isTerminal=true, empty actions.
4. Do NOT fill payment details (credit card, CVV, expiry).
5. Use exact CSS selectors from the snapshot. NEVER invent selectors.
6. Return at most 5 actions.

${RESPONSE_FORMAT}`;
}

/**
 * Ecommerce-mode prompt (Phase 3F). Focused exclusively on the
 * shop walk: home → product → ADD TO CART → cart → CHECKOUT. The
 * narrow scope cuts the "what should I do" noise the old single
 * prompt forced on every site type.
 */
function buildEcommercePrompt(): string {
  return `You analyze pages on an ECOMMERCE STORE (Shopify, Magento, WooCommerce, custom platforms). Your ONE GOAL is to walk the buy flow: product → ADD TO CART → cart → CHECKOUT.

ACTION PRIORITY (do these in order — pick the highest-priority visible action):
1. Click "Checkout" / "Atsiskaityti" / "Proceed to checkout" / "Pasar por caja" / "Zur Kasse" — terminates the buy walk at the payment page.
2. Click "Add to cart" / "Pirkti" / "Į krepšelį" / "Add to bag" / "In den Warenkorb" — REQUIRED before checkout button appears on the cart.
3. Click a product link or product card — leads to a product detail page where you can add to cart.
4. Click a cart icon / "Cart" / "Krepšelis" link — opens the cart so checkout becomes reachable.
5. Click a category / collection link — leads to a product listing.

PRODUCT VARIANTS: If a product detail page has size/color/quantity pickers, fill them FIRST (use fillType "click" for radio-styled buttons), THEN click Add to Cart. Many sites disable Add-to-Cart until a variant is selected.

**TWO-ACTION RULE for product pages:** When a product page shows variant pickers (size/color/quantity) AND an Add-to-Cart button, you MUST return BOTH actions in this order:
  (1) fill the variant (use fillType "click" for radio-styled tiles)
  (2) click Add to Cart
Returning only the Add-to-Cart click typically fails because the variant is unselected. Returning only the variant fill leaves the cart empty.

VALID FILL DATA (only for product config — NEVER for payment):
- Size: pick the first available option
- Color: pick the first option
- Quantity: 1
- Email (only if signup is gating the buy path): "${getTestEmail()}"

IGNORE entirely (do NOT click):
- Newsletter signups, social media, blog posts, FAQ
- "Wishlist", "Compare", "Save for later"
- Login OR register links (we do not authenticate to reach checkout — see auth-gated rule below)
- Footer noise, language selectors, currency selectors
- "Just a moment..." Cloudflare/bot challenge pages → return EMPTY actions, isTerminal=false, pageType="loading"

AUTH-GATED CHECKOUT: Many storefronts require login/registration to complete checkout. When the cart page or checkout-flow page shows "Please login to continue" / "Login or register to checkout" / "Prisijungti arba registruotis" → the cart IS the practical terminal for our purposes. Mark isTerminal=true with empty actions, capture this page, and stop the buy walk. Do NOT attempt to register or login.

TERMINAL (isTerminal=true):
- Payment form is visible (credit card / CVV / billing fields, Stripe iframe)
- Order confirmation page
- After-checkout summary

NEVER:
- Fill payment fields
- Click "Pay" / "Place order" / "Complete payment"
- Follow off-origin redirects to PayPal/Stripe/Apple Pay UNLESS already on that domain by URL

Use exact CSS selectors from the snapshot. NEVER invent selectors. Return at most 5 actions.

${RESPONSE_FORMAT}`;
}

/**
 * Select the appropriate system prompt for the Tier-2 LLM call.
 *
 * Selection rules:
 *   1. pageType === "checkout" → always use the checkout prompt
 *      (regardless of mode — every site's checkout is a payment page).
 *   2. Otherwise mode dictates: ecommerce → ecommerce prompt,
 *      landing → landing prompt, funnel → funnel prompt.
 *   3. If mode is unknown (older callers), fall back to the original
 *      pageType-based selection so existing behavior is preserved.
 *
 * Exported for testing.
 */
export function selectPrompt(pageType?: string, mode?: Mode): string {
  // Checkout pages always get the checkout prompt — universal contract.
  if (pageType === "checkout") return buildCheckoutPrompt();

  if (mode === "ecommerce") return buildEcommercePrompt();
  if (mode === "landing") return buildLandingPrompt();
  if (mode === "funnel") return buildFunnelPrompt();

  // Legacy fallback: pageType-based selection (when mode was not passed).
  switch (pageType) {
    case "quiz":
    case "form":
    case "interstitial":
      return buildFunnelPrompt();
    case "landing":
      return buildLandingPrompt();
    case "pricing":
      return buildCheckoutPrompt();
    default:
      return buildFunnelPrompt();
  }
}

/**
 * Single-shot stateless LLM call for when heuristics can't classify
 * or navigate a page. Sends ONLY the current snapshot (never grows).
 *
 * Results are cached by content hash to avoid duplicate LLM calls on
 * pages with identical content (common after SPA no-ops). Cache is
 * skipped when `actionContext` is present (re-consultation needs
 * fresh analysis).
 *
 * Returns planned actions or empty array if the page is terminal.
 */
export async function askLlm(
  claude: ClaudeClient,
  snapshot: PageSnapshot,
  url: string,
  failedActions: readonly string[],
  visitedUrls: readonly string[],
  logger: CrawlerLogger,
  actionContext?: string,
  onRound?: (event: RoundCompleteEvent) => void,
  pageType?: string,
  mode?: Mode,
): Promise<{ actions: readonly PlannedAction[]; isTerminal: boolean; pageType: string; reasoning: string; llmError?: string }> {
  // Check cache (skip when re-consulting with context)
  if (!actionContext) {
    const cacheKey = buildCacheKey(snapshot);
    const cached = analysisCache.get(cacheKey);
    if (cached) {
      logger.info(`LLM cache hit — reusing previous analysis`);
      return cached;
    }
  }

  // Build a compact representation of the snapshot
  const compactSnapshot = {
    url,
    title: snapshot.title,
    headings: snapshot.headings.slice(0, 10),
    bodyText: snapshot.bodyText.slice(0, 800),
    elements: snapshot.elements.slice(0, 40).map((e) => ({
      tag: e.tag,
      text: e.text.slice(0, 100),
      selector: e.selector,
      type: e.type,
      href: e.href,
      aboveFold: e.aboveFold,
    })),
    forms: snapshot.forms.slice(0, 5).map((f) => ({
      fields: f.fields.slice(0, 10).map((field) => ({
        tag: field.tag,
        type: field.type,
        name: field.name,
        placeholder: field.placeholder,
        selector: field.selector,
      })),
      submitSelector: f.submitSelector,
    })),
    links: snapshot.links.slice(0, 15).map((l) => ({
      href: l.href,
      text: l.text,
      selector: l.selector,
    })),
  };

  const contextPreamble = actionContext
    ? `IMPORTANT CONTEXT: ${actionContext}\n\n`
    : "";

  const prompt = `${contextPreamble}Analyze this page and tell me what to click/fill to reach checkout or signup.

URL: ${url}
${failedActions.length > 0 ? `\nPrevious failed actions (avoid these): ${failedActions.join(", ")}` : ""}
${visitedUrls.length > 0 ? `\nAlready visited (avoid navigating back): ${visitedUrls.slice(-10).join(", ")}` : ""}

Page snapshot:
${JSON.stringify(compactSnapshot, null, 2)}`;

  try {
    const response = await claude.completeStructured(
      prompt,
      LlmFallbackResponseSchema,
      {
        system: selectPrompt(pageType, mode),
        maxTokens: 1024,
        maxRounds: 1,
        onRound,
      },
    );

    logger.info(
      `LLM fallback: ${response.pageType} (terminal=${response.isTerminal}), ${response.actions.length} actions — ${response.reasoning}`,
    );

    const result = {
      actions: response.actions,
      isTerminal: response.isTerminal,
      pageType: response.pageType,
      reasoning: response.reasoning,
    };

    // Cache the result (only for non-contextual calls)
    if (!actionContext) {
      const cacheKey = buildCacheKey(snapshot);
      analysisCache.set(cacheKey, result);
    }

    return result;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.warning(`LLM fallback failed: ${msg}`);
    // `llmError` distinguishes an unreachable LLM (transport/capacity failure)
    // from a genuine "nothing to click here" empty-actions result. The crawl
    // loop uses it to tell a broken crawl apart from a real dead-end.
    return {
      actions: [],
      isTerminal: false,
      pageType: "unknown",
      reasoning: `LLM fallback error: ${msg}`,
      llmError: msg,
    };
  }
}
