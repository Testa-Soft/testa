/**
 * Per-mode exploration policy. Centralizes the dials that vary across
 * modes — branch scoring boosts, link-exclusion filter, branch budget,
 * and the LLM-prompt-kind selector.
 *
 * Funnel mode is intentionally the most conservative: it mirrors today's
 * behavior so the existing regression sites (perfectbody, bioma) never
 * regress when the mode detector picks Funnel.
 */
import type { Mode } from "./types.js";

export interface ModePolicy {
  readonly mode: Mode;
  /**
   * Regex of link/button text patterns to filter OUT during branch
   * collection. A match here returns score=0 in scoreLink. Funnel mode
   * excludes informational nav (about/blog/faq) so the crawler stays
   * focused on the funnel; Ecommerce/Landing keep those because they
   * are real templates to capture.
   */
  readonly excludeLinkTextRe: RegExp;
  /**
   * Extra CTA priority rules tried BEFORE the universal funnel CTA list
   * in scoreCta. Each entry is `[regex, score]`; the first match wins.
   * Funnel mode has no extras (today's behavior); Ecommerce boosts
   * shop/cart/account; Landing boosts pricing/demo/contact.
   */
  readonly extraCtaPriority: ReadonlyArray<readonly [RegExp, number]>;
  /** Max branches pushed per page in collectBranches. */
  readonly branchCap: number;
  /** Which prompt template the Tier-2/3 LLM uses. */
  readonly promptKind: "funnel" | "ecommerce" | "landing";
}

// Existing universal exclusion regex (kept here for funnel parity).
const FUNNEL_EXCLUDE_RE =
  /\b(login|log\s*in|sign\s*in|faq|help|blog|terms|privacy|careers|sitemap|contact\s*us|cookie|imprint|about\s*us)\b/i;

// Looser exclusion for Ecommerce/Landing: keep about/blog/faq/contact as
// they are real informational templates the audit benefits from seeing.
const STOREFRONT_EXCLUDE_RE =
  /\b(login|log\s*in|sign\s*in|terms|privacy|careers|sitemap|cookie|imprint)\b/i;

// Ecommerce-specific CTA boosts. Layered on top of the universal
// scoreCta patterns; first regex hit wins. Note: `\b` is intentionally
// omitted on patterns containing non-ASCII characters (š, ž, etc.)
// because JavaScript's word-boundary doesn't treat them as word chars
// and would refuse to match.
const ECOMMERCE_CTA_BOOSTS: ReadonlyArray<readonly [RegExp, number]> = [
  [/\b(add\s*to\s*cart|add\s*to\s*bag)\b/i, 95],
  [/\bcart\b/i, 80],
  [/krep[sš]elis/i, 80],
  [/\bwarenkorb\b/i, 80],
  [/\b(shop|store|collection|category|products?|katalog|sortiments)\b/i, 70],
  [/\b(account|login|register|sign\s*up)\b/i, 55],
  [/\bsearch\b/i, 30],
  [/paie[sš]ka/i, 30],
  [/\bsuche\b/i, 30],
];

// Landing-specific CTA boosts: signup / demo / contact are the
// conversion paths on marketing sites.
const LANDING_CTA_BOOSTS: ReadonlyArray<readonly [RegExp, number]> = [
  [/\b(pricing|plans|see\s*pricing)\b/i, 80],
  [/\b(book\s*(a\s*)?demo|request\s*(a\s*)?demo|schedule\s*(a\s*)?demo)\b/i, 78],
  [/\b(sign\s*up|signup|create\s*account|get\s*started)\b/i, 75],
  [/\b(contact|contact\s*us|get\s*in\s*touch)\b/i, 50],
];

const FUNNEL_POLICY: ModePolicy = {
  mode: "funnel",
  excludeLinkTextRe: FUNNEL_EXCLUDE_RE,
  extraCtaPriority: [],
  branchCap: 5,           // matches today's collectBranches cap
  promptKind: "funnel",
};

const ECOMMERCE_POLICY: ModePolicy = {
  mode: "ecommerce",
  excludeLinkTextRe: STOREFRONT_EXCLUDE_RE,
  extraCtaPriority: ECOMMERCE_CTA_BOOSTS,
  branchCap: 7,           // breadth — explore product/collection/cart/account
  promptKind: "ecommerce",
};

const LANDING_POLICY: ModePolicy = {
  mode: "landing",
  excludeLinkTextRe: STOREFRONT_EXCLUDE_RE,
  extraCtaPriority: LANDING_CTA_BOOSTS,
  branchCap: 5,
  promptKind: "landing",
};

/**
 * Look up the policy for a given mode. Pure — safe to call anywhere.
 * Unknown values fall back to the funnel policy, the safest choice
 * because it matches today's behavior.
 */
export function getPolicyForMode(mode: Mode): ModePolicy {
  switch (mode) {
    case "funnel":
      return FUNNEL_POLICY;
    case "ecommerce":
      return ECOMMERCE_POLICY;
    case "landing":
      return LANDING_POLICY;
    default:
      return FUNNEL_POLICY;
  }
}
