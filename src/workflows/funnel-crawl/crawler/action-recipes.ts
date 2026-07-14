import type { PageSnapshot } from "../types.js";
import type { PageClassification } from "./page-classifier.js";
import { matchField, getTestEmail } from "./field-matcher.js";

export interface PlannedAction {
  readonly type: "click" | "fill";
  readonly selector: string;
  readonly label: string;
  readonly value?: string;
  readonly fillType?: "text" | "email" | "select" | "checkbox" | "radio" | "click";
}

// ─── CTA priority scoring ───

/**
 * Auth (login / signup / register) text. These are conversion dead-ends —
 * signup forms gate on captcha/email-verification and login needs existing
 * credentials — so they are deprioritized everywhere: ranked at the bottom
 * of on-page CTA selection AND deferred to the bottom of the branch stack.
 * They are NOT dropped (invariant #10): the signup/login state is still
 * captured, just explored last, after the purchase path.
 */
const AUTH_TEXT_RE =
  /\b(sign\s*up|signup|register|create\s*(an?\s*|your\s*)?account|log\s*in|login|sign\s*in)\b/i;

/** Clear purchase-intent CTAs. Promoted to the main tier even when they
 *  live in the header/footer (the "BUY NOW" exception). */
const BUY_NOW_RE =
  /\b(buy\s*now|purchase|check\s*?out|add\s*to\s*cart|complete\s*purchase|place\s*order)\b/i;

/**
 * Conversion-intent URL paths — a LANGUAGE-AGNOSTIC signal that a link leads
 * toward purchase/checkout. Elevates a link to the primary tier regardless of
 * its anchor text, so non-English storefronts (e.g. a Lithuanian Shopify whose
 * "Apsipirkti dabar" / collection links score 0 on English CTA text) still get
 * their commerce path followed instead of starving in the secondary pool.
 * Note: signup/login paths are intentionally excluded — they stay deferred.
 */
const CONVERSION_URL_RE =
  /\/(cart|checkout|basket|products?|collections?|shop|store|buy|order|subscribe|pricing|plans?)(\/|$|\?)/i;

/** Extract the pathname from an absolute or root-relative href. */
function hrefPathname(href: string): string {
  try {
    return new URL(href).pathname;
  } catch {
    return href.startsWith("/") ? (href.split(/[?#]/)[0] ?? "") : "";
  }
}

// ─── Branch tier score bands (higher = explored first by the DFS stack) ───
// ONLY main-content CTAs (and promoted header/footer CTAs) are "primary".
// Every other navigational link — content links AND header/footer/nav —
// collapses into a single low SECONDARY pool that is hard-capped and explored
// sparingly (see MAX_SECONDARY_BRANCHES in the crawl loop). This is the
// "as few new directions as possible" rule: follow the conversion CTA path,
// don't spider every in-content link (SEO link-farms, footer nav, etc.).
/** Forward CTA in main page content, or a promoted header/footer CTA. */
const TIER_MAIN_CTA = 1000;
/** Any other navigational link (content or chrome) — capped + sparse. */
const TIER_SECONDARY = 100;
/** Login/signup/register — deferred to near-last (capture-not-submit). */
const TIER_AUTH = 10;
/** Score used for auth text in on-page CTA selection (findBestCta). */
const AUTH_CTA_SCORE = 3;

/** Branch tier of a score, for crawl-loop budgeting. */
export type BranchTier = "primary" | "secondary" | "auth";
export function branchTier(score: number): BranchTier {
  if (score >= TIER_MAIN_CTA) return "primary";
  if (score <= TIER_AUTH) return "auth";
  return "secondary";
}

const CTA_PRIORITY: ReadonlyArray<readonly [RegExp, number]> = [
  [/\b(buy\s*now|purchase|checkout)\b/i, 100],
  [/\bsubscribe\b/i, 90],
  [/\b(start\s*quiz|take\s*the\s*quiz|begin|get\s*started)\b/i, 85],
  [/\b(get\s*my\s*(plan|results?)|see\s*(my\s*)?(results?|plan))\b/i, 78],
  [/\b(add\s*to\s*cart|shop\s*now)\b/i, 75],
  [/\b(continue|next|proceed)\b/i, 60],
  [/\b(try\s*(it\s*)?free|free\s*trial|start\s*free)\b/i, 70],
  [/\b(learn\s*more|see\s*more|read\s*more)\b/i, 20],
  // Auth CTAs rank below every genuine conversion CTA — only chosen when
  // nothing else forward exists. Must stay LAST (scoreCta returns first match).
  [AUTH_TEXT_RE, AUTH_CTA_SCORE],
];

const CONTINUE_NEXT_RE = /^(continue|next|proceed|go|submit)$/i;
const DISMISS_RE = /^(continue|got\s*it|ok|i\s*understand|dismiss|close|next)$/i;

// ─── Negative-filter link scoring ───

const EXCLUDE_LINK_TEXT_RE =
  /\b(faq|help|blog|terms|privacy|careers|sitemap|contact\s*us|cookie|imprint|about\s*us)\b/i;

const EXCLUDE_HREF_RE =
  /facebook\.com|twitter\.com|x\.com|instagram\.com|linkedin\.com|youtube\.com|tiktok\.com|mailto:|tel:/i;

const LANGUAGE_SELECTOR_RE = /^[A-Z]{2,3}$/;

/**
 * Score a CTA button text for priority. Higher = more likely to lead to
 * payment/signup. Returns 0 for unrecognized text.
 */
export function scoreCta(text: string): number {
  for (const [pattern, score] of CTA_PRIORITY) {
    if (pattern.test(text)) return score;
  }
  return 0;
}

export interface BranchCandidate {
  readonly text: string;
  readonly href: string | null;
  /** Page region the element lives in. Undefined is treated as "main". */
  readonly region?: "header" | "footer" | "nav" | "main";
  /** True when this same text appears as a CTA in the main content —
   *  promotes a header/footer CTA into the main tier. */
  readonly repeatedInMain?: boolean;
}

/**
 * Conversion-first, region-aware branch score. Higher = explored first by
 * the depth-first stack. Tiers:
 *
 *   main-content CTA (or promoted header CTA)  →  TIER_MAIN_CTA + ctaScore
 *   other main-content navigation link          →  TIER_MAIN_OTHER
 *   header/footer/nav link                       →  TIER_SECONDARY
 *   login/signup/register                        →  TIER_AUTH (deferred)
 *   noise (blog/FAQ/social/lang) / non-direction →  0 (never followed)
 *
 * Header/footer CTAs are lifted into the main tier ONLY when they are a clear
 * BUY-NOW CTA or repeat a main-content CTA. A clickable that is neither a link
 * (no href) nor a recognized CTA is NOT a navigational direction (e.g. an
 * accordion/carousel toggle) and scores 0 — keeping the crawl from branching
 * on every in-page widget.
 */
export function scoreBranch(input: BranchCandidate): number {
  const t = input.text.trim();
  if (!t) return 0;
  if (input.href && EXCLUDE_HREF_RE.test(input.href)) return 0;
  if (LANGUAGE_SELECTOR_RE.test(t)) return 0;

  // Auth deferred to near-last regardless of region (we capture, never submit).
  if (AUTH_TEXT_RE.test(t)) return TIER_AUTH;

  // Negative filters — exclude noise
  if (EXCLUDE_LINK_TEXT_RE.test(t)) return 0;

  // Language-agnostic conversion-intent URL → primary tier (handles non-English
  // storefronts whose CTA text isn't recognized). Checked before text scoring.
  if (input.href && CONVERSION_URL_RE.test(hrefPathname(input.href))) {
    return TIER_MAIN_CTA;
  }

  const cta = scoreCta(t); // 0..100
  const hasHref = Boolean(input.href);

  // Not a navigational direction: no link target AND not a recognized CTA.
  if (!hasHref && cta === 0) return 0;

  const inMain = input.region === undefined || input.region === "main";
  const promoted = BUY_NOW_RE.test(t) || (input.repeatedInMain ?? false);

  // PRIMARY only when it's an actual CTA in main content (or a promoted
  // header/footer CTA). Non-CTA links — even in main content — are secondary.
  if (cta > 0 && (inMain || promoted)) {
    return TIER_MAIN_CTA + cta;
  }
  return TIER_SECONDARY;
}

/**
 * Get a recipe of deterministic actions for a classified page.
 * Returns empty array for "unknown" type — triggers LLM fallback.
 */
export function getRecipe(
  snapshot: PageSnapshot,
  classification: PageClassification,
): readonly PlannedAction[] {
  switch (classification.pageType) {
    case "quiz":
      return getQuizRecipe(snapshot, classification);
    case "form":
      return getFormRecipe(snapshot);
    case "landing":
      return getLandingRecipe(snapshot);
    case "pricing":
      return getPricingRecipe(snapshot);
    case "checkout":
      return []; // Terminal — no action
    case "interstitial":
      return getInterstitialRecipe(snapshot);
    case "unknown":
      return []; // Triggers LLM fallback
    default:
      return [];
  }
}

// ─── Quiz recipes ───

function getQuizRecipe(
  snapshot: PageSnapshot,
  classification: PageClassification,
): readonly PlannedAction[] {
  switch (classification.subType) {
    case "email-capture":
      return getEmailCaptureRecipe(snapshot);
    case "text-input":
      return getTextInputRecipe(snapshot);
    case "multi-select":
    case "single-select":
    default:
      return []; // Defer to Tier 2 LLM — quiz option selection needs semantic understanding
  }
}

function getTextInputRecipe(
  snapshot: PageSnapshot,
): readonly PlannedAction[] {
  const actions: PlannedAction[] = [];

  // Match visible inputs to field-matcher — check both forms AND standalone elements
  const formFields = snapshot.forms.flatMap((f) => f.fields);
  const textFieldsFromForms = formFields.filter(
    (f) =>
      f.tag === "input" &&
      (f.type === "text" || f.type === "number" || f.type === null),
  );

  // Also find inputs in elements[] that aren't in any form (React SPAs often skip <form> tags)
  const formSelectors = new Set(formFields.map((f) => f.selector));
  const textElementInputs = snapshot.elements.filter(
    (el) =>
      el.tag === "input" &&
      (el.type === "text" || el.type === "number" || el.type === null) &&
      !formSelectors.has(el.selector),
  );

  // Track how many times each test-data key has been matched in this
  // snapshot. When the same key (e.g. weight_lbs) is matched twice —
  // typical for "current weight" + "goal weight" — the 2nd call to
  // matchField() returns the secondary value (target_weight_lbs=150)
  // so the form's current≠goal validation passes.
  const keyOccurrences = new Map<string, number>();

  // Fill form fields first
  for (const field of textFieldsFromForms) {
    const probe = matchField(field, 0);
    const occurrence = probe ? (keyOccurrences.get(probe.key) ?? 0) : 0;
    const match = matchField(field, occurrence);
    if (match) {
      keyOccurrences.set(match.key, occurrence + 1);
      actions.push({
        type: "fill",
        selector: field.selector,
        label: field.name || field.placeholder || "input",
        value: match.value,
        fillType: "text",
      });
    }
  }

  // Then fill standalone element inputs (using text/placeholder/name as hints)
  for (const el of textElementInputs) {
    const probeInput = {
      name: el.name,
      placeholder: el.placeholder,
      type: el.type,
      label: el.text,
    };
    const probe = matchField(probeInput, 0);
    const occurrence = probe ? (keyOccurrences.get(probe.key) ?? 0) : 0;
    const match = matchField(probeInput, occurrence);
    if (match) {
      keyOccurrences.set(match.key, occurrence + 1);
      actions.push({
        type: "fill",
        selector: el.selector,
        label: el.name || el.placeholder || el.text || "input",
        value: match.value,
        fillType: "text",
      });
    }
  }

  // Click Continue/Next
  const continueBtn = findContinueButton(snapshot);
  if (continueBtn) {
    actions.push({
      type: "click",
      selector: continueBtn.selector,
      label: continueBtn.text,
    });
  }

  return actions;
}

function getEmailCaptureRecipe(
  snapshot: PageSnapshot,
): readonly PlannedAction[] {
  const actions: PlannedAction[] = [];

  // Find email field — check both forms and standalone elements
  const allFields = snapshot.forms.flatMap((f) => f.fields);
  let emailField = allFields.find(
    (f) =>
      f.type === "email" ||
      /email/i.test(f.name ?? "") ||
      /email/i.test(f.placeholder ?? ""),
  );

  // Also check elements[] for email inputs not inside a <form>
  let emailFromElement = false;
  if (!emailField) {
    const emailEl = snapshot.elements.find(
      (el) =>
        el.tag === "input" &&
        (el.type === "email" ||
          /email/i.test(el.name ?? "") ||
          /email/i.test(el.placeholder ?? "")),
    );
    if (emailEl) {
      emailField = {
        tag: emailEl.tag,
        type: emailEl.type,
        name: emailEl.name,
        placeholder: emailEl.placeholder,
        required: emailEl.required,
        selector: emailEl.selector,
      };
      emailFromElement = true;
    }
  }

  if (emailField) {
    actions.push({
      type: "fill",
      selector: emailField.selector,
      label: emailField.name || emailField.placeholder || "email",
      value: getTestEmail(),
      fillType: "email",
    });
  }

  // Also fill any other text fields (name, phone, etc.) from forms
  const formSelectors = new Set(allFields.map((f) => f.selector));
  for (const field of allFields) {
    if (field === emailField) continue;
    if (
      field.tag !== "input" ||
      (field.type !== "text" && field.type !== "tel" && field.type !== null)
    ) {
      continue;
    }
    const match = matchField(field);
    if (match) {
      actions.push({
        type: "fill",
        selector: field.selector,
        label: field.name || field.placeholder || "input",
        value: match.value,
        fillType: "text",
      });
    }
  }

  // Also fill standalone element inputs not in forms
  for (const el of snapshot.elements) {
    if (el.tag !== "input") continue;
    if (el.type !== "text" && el.type !== "tel" && el.type !== null) continue;
    if (formSelectors.has(el.selector)) continue;
    if (emailFromElement && el.selector === emailField?.selector) continue;
    const match = matchField({
      name: el.name,
      placeholder: el.placeholder,
      type: el.type,
      label: el.text,
    });
    if (match) {
      actions.push({
        type: "fill",
        selector: el.selector,
        label: el.name || el.placeholder || el.text || "input",
        value: match.value,
        fillType: "text",
      });
    }
  }

  // Check privacy/terms checkbox if present
  const privacyCheckbox = snapshot.elements.find(
    (el) =>
      el.tag === "input" &&
      el.type === "checkbox" &&
      /priv|terms|agree|consent|accept|gdpr/i.test(
        (el.text || "") + (el.name || ""),
      ),
  );
  if (privacyCheckbox) {
    actions.push({
      type: "fill",
      selector: privacyCheckbox.selector,
      label: privacyCheckbox.text || "privacy checkbox",
      fillType: "checkbox",
    });
  }

  // Click submit/continue
  const submitBtn =
    findSubmitButton(snapshot) ?? findContinueButton(snapshot);
  if (submitBtn) {
    actions.push({
      type: "click",
      selector: submitBtn.selector,
      label: submitBtn.text,
    });
  }

  return actions;
}

// ─── Form recipe ───

function getFormRecipe(snapshot: PageSnapshot): readonly PlannedAction[] {
  const actions: PlannedAction[] = [];

  for (const form of snapshot.forms) {
    for (const field of form.fields) {
      if (field.tag === "input" && (field.type === "hidden" || field.type === "submit")) {
        continue;
      }

      if (field.tag === "input" && (field.type === "checkbox" || field.type === "radio")) {
        actions.push({
          type: "fill",
          selector: field.selector,
          label: field.name || field.placeholder || "option",
          fillType: field.type,
        });
        continue;
      }

      if (field.tag === "select") {
        // Select first non-placeholder option — handled by recipe executor
        actions.push({
          type: "fill",
          selector: field.selector,
          label: field.name || field.placeholder || "select",
          fillType: "select",
        });
        continue;
      }

      const match = matchField(field);
      if (match) {
        actions.push({
          type: "fill",
          selector: field.selector,
          label: field.name || field.placeholder || "input",
          value: match.value,
          fillType: field.type === "email" ? "email" : "text",
        });
      }
    }

    // Submit button — look up actual button text for better text-fallback
    if (form.submitSelector) {
      const submitEl = snapshot.elements.find(
        (e) => e.selector === form.submitSelector,
      );
      actions.push({
        type: "click",
        selector: form.submitSelector,
        label: submitEl?.text || "submit",
      });
    }
  }

  // Check for privacy/terms checkbox in standalone elements (outside <form>)
  // React SPAs often render checkboxes outside form tags
  const formSelectors = new Set(
    snapshot.forms.flatMap((f) => f.fields.map((fi) => fi.selector)),
  );
  const privacyCheckbox = snapshot.elements.find(
    (el) =>
      el.tag === "input" &&
      el.type === "checkbox" &&
      !formSelectors.has(el.selector) &&
      /priv|terms|agree|consent|accept|gdpr/i.test(
        (el.text || "") + (el.name || ""),
      ),
  );
  if (privacyCheckbox) {
    actions.push({
      type: "fill",
      selector: privacyCheckbox.selector,
      label: privacyCheckbox.text || "privacy checkbox",
      fillType: "checkbox",
    });
  }

  // If no forms found, fall back to individual elements
  if (snapshot.forms.length === 0) {
    const submitBtn = findSubmitButton(snapshot) ?? findContinueButton(snapshot);
    if (submitBtn) {
      actions.push({
        type: "click",
        selector: submitBtn.selector,
        label: submitBtn.text,
      });
    }
  }

  return actions;
}

// ─── Landing recipe ───

function getLandingRecipe(
  snapshot: PageSnapshot,
): readonly PlannedAction[] {
  // Find highest-priority CTA
  const cta = findBestCta(snapshot);
  if (!cta) return [];
  return [
    {
      type: "click",
      selector: cta.selector,
      label: cta.text,
    },
  ];
}

// ─── Pricing recipe ───

function getPricingRecipe(
  snapshot: PageSnapshot,
): readonly PlannedAction[] {
  const BUY_RE = /\b(buy\s*now|subscribe|choose\s*(this\s*)?plan|select\s*plan|upgrade|get\s*started|start\s*free|try\s*free)\b/i;
  const buyBtn = snapshot.elements.find(
    (el) => BUY_RE.test(el.text) && el.aboveFold,
  );
  if (buyBtn) {
    return [
      { type: "click", selector: buyBtn.selector, label: buyBtn.text },
    ];
  }

  // Fallback: any buy button below fold
  const buyBtnAny = snapshot.elements.find((el) => BUY_RE.test(el.text));
  if (buyBtnAny) {
    return [
      { type: "click", selector: buyBtnAny.selector, label: buyBtnAny.text },
    ];
  }

  // Last resort: best CTA
  const cta = findBestCta(snapshot);
  if (cta) {
    return [{ type: "click", selector: cta.selector, label: cta.text }];
  }

  return [];
}

// ─── Interstitial recipe ───

function getInterstitialRecipe(
  snapshot: PageSnapshot,
): readonly PlannedAction[] {
  const dismissBtn = snapshot.elements.find((el) =>
    DISMISS_RE.test(el.text.trim()),
  );
  if (dismissBtn) {
    return [
      { type: "click", selector: dismissBtn.selector, label: dismissBtn.text },
    ];
  }

  // Fallback: click the first button
  const firstBtn = snapshot.elements.find(
    (el) => el.tag === "button" || el.tag === "a",
  );
  if (firstBtn) {
    return [
      { type: "click", selector: firstBtn.selector, label: firstBtn.text },
    ];
  }

  return [];
}

// ─── Shared helpers ───

function findContinueButton(
  snapshot: PageSnapshot,
): { selector: string; text: string } | null {
  const btn = snapshot.elements.find((el) =>
    CONTINUE_NEXT_RE.test(el.text.trim()),
  );
  return btn ? { selector: btn.selector, text: btn.text } : null;
}

function findSubmitButton(
  snapshot: PageSnapshot,
): { selector: string; text: string } | null {
  // Check form submit selectors first
  for (const form of snapshot.forms) {
    if (form.submitSelector) {
      // Find the element for its text
      const el = snapshot.elements.find(
        (e) => e.selector === form.submitSelector,
      );
      return {
        selector: form.submitSelector,
        text: el?.text ?? "submit",
      };
    }
  }

  // Look for submit-like buttons
  const SUBMIT_RE = /\b(submit|send|sign\s*up|register|create|join|start)\b/i;
  const submitBtn = snapshot.elements.find(
    (el) => SUBMIT_RE.test(el.text) && (el.tag === "button" || el.tag === "a"),
  );
  return submitBtn
    ? { selector: submitBtn.selector, text: submitBtn.text }
    : null;
}

/**
 * Find the best CTA on the page by scoring all clickable elements.
 * Prefers above-fold elements.
 */
export function findBestCta(
  snapshot: PageSnapshot,
): { selector: string; text: string } | null {
  let best: { selector: string; text: string; score: number } | null = null;

  for (const el of snapshot.elements) {
    if (!el.text) continue;
    if (el.tag !== "button" && el.tag !== "a" && !el.href) continue;

    let score = scoreCta(el.text);
    if (score === 0) continue;

    // Boost above-fold
    if (el.aboveFold) score += 5;

    if (!best || score > best.score) {
      best = { selector: el.selector, text: el.text, score };
    }
  }

  return best ? { selector: best.selector, text: best.text } : null;
}
