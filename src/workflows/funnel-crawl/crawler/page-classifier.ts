import type { PageSnapshot } from "../types.js";

export interface PageClassification {
  readonly pageType:
    | "quiz"
    | "form"
    | "landing"
    | "pricing"
    | "checkout"
    | "interstitial"
    | "unknown";
  readonly confidence: number;
  readonly subType?:
    | "single-select"
    | "multi-select"
    | "text-input"
    | "email-capture";
  readonly signals: readonly string[];
}

// ─── Signal helpers ───

const PROGRESS_RE = /step\s*\d+|question\s*\d+|\d+\s*\/\s*\d+|\d+\s*of\s*\d+/i;
const CONTINUE_NEXT_RE = /^(continue|next|proceed|go|submit|get\s*started)$/i;
const QUIZ_KEYWORD_RE = /\bquiz\b|\bassessment\b|\bsurvey\b/i;
const QUIZ_URL_RE = /\/(quiz|survey|onboarding)\b/i;

/** Matches cookie consent / privacy dialog button text in any language.
 *  Uses (?:^|[\s,;:]) instead of \b because \b doesn't work with
 *  non-ASCII characters like ū, ė, š in Lithuanian/Baltic text. */
const COOKIE_CONSENT_TEXT_RE =
  /cookie|consent|privacy|gdpr|slapuk|sutink|priim|b[uū]tin|neb[uū]tin|essential|non-essential|akzeptier|accepter|aceptar|accetta|necessary|preferences|reject\s*all|accept\s*all|manage\s*cookies/i;
const PAYMENT_FIELD_RE = /card|cvv|cvc|billing|expir|routing|iban|swift/i;
const PAYMENT_BUTTON_RE = /\b(pay|place\s*order|complete\s*purchase|confirm\s*order)\b/i;
const PRICE_RE = /\$\d+|\€\d+|£\d+|\d+\s*\/\s*(mo|month|yr|year|week)/i;
const PRICING_HEADING_RE = /\b(pricing|plans|packages|membership|subscription)\b/i;
const BUY_SUBSCRIBE_RE = /\b(buy\s*now|subscribe|choose\s*(this\s*)?plan|select\s*plan|upgrade)\b/i;

/**
 * Classify a page based on its snapshot data using local heuristics.
 * Pure function — no side effects, no network calls.
 *
 * @param url — Optional page URL. When provided, URL pathname signals
 *   (e.g. `/checkout`, `/payment`) boost checkout detection. This catches
 *   checkout pages whose payment fields are in iframes (Stripe) and thus
 *   absent from the snapshot's form fields.
 */
export function classifyPage(snapshot: PageSnapshot, url?: string): PageClassification {
  const scores: Record<string, { score: number; signals: string[] }> = {
    checkout: { score: 0, signals: [] },
    quiz: { score: 0, signals: [] },
    form: { score: 0, signals: [] },
    pricing: { score: 0, signals: [] },
    interstitial: { score: 0, signals: [] },
    landing: { score: 0, signals: [] },
  };

  scoreCheckout(snapshot, scores.checkout!, url);
  scoreQuiz(snapshot, scores.quiz!, url);
  scoreForm(snapshot, scores.form!);
  scorePricing(snapshot, scores.pricing!);
  scoreInterstitial(snapshot, scores.interstitial!);
  scoreLanding(snapshot, scores.landing!);

  // Pick winner by priority order on ties: checkout > quiz > form > pricing > interstitial > landing
  const priority: Array<PageClassification["pageType"]> = [
    "checkout",
    "quiz",
    "form",
    "pricing",
    "interstitial",
    "landing",
  ];

  const thresholds: Record<string, number> = {
    checkout: 0.35,
    quiz: 0.45,
    form: 0.40,
    pricing: 0.40,
    interstitial: 0.50,
    landing: 0.30,
  };

  // Pick the FIRST type (in priority order) that passes its threshold.
  // Priority order is decisive: checkout at 0.40 beats form at 0.80
  // because checkout signals (payment fields) are highly specific.
  let bestType: PageClassification["pageType"] = "unknown";
  let bestScore = 0;
  let bestSignals: string[] = [];

  for (const type of priority) {
    const entry = scores[type]!;
    const threshold = thresholds[type]!;
    if (entry.score >= threshold) {
      bestType = type;
      bestScore = entry.score;
      bestSignals = entry.signals;
      break;
    }
  }

  // Determine quiz subType
  let subType: PageClassification["subType"] | undefined;
  if (bestType === "quiz") {
    subType = detectQuizSubType(snapshot);
  }

  return {
    pageType: bestType,
    confidence: Math.min(1, bestScore),
    subType,
    signals: bestSignals,
  };
}

// ─── Per-type scoring ───

const CHECKOUT_URL_RE = /\/(checkout|payment)\b/i;
const CHECKOUT_HEADING_RE =
  /\b(checkout|order\s*summary|payment\s*(info|method|details)?|billing\s*(info|details)?)\b/i;

function scoreCheckout(
  snapshot: PageSnapshot,
  out: { score: number; signals: string[] },
  url?: string,
): void {
  // Payment fields
  const allFields = (snapshot.forms ?? []).flatMap((f) => f.fields ?? []);
  const paymentFields = allFields.filter(
    (f) =>
      PAYMENT_FIELD_RE.test(f.name ?? "") ||
      PAYMENT_FIELD_RE.test(f.placeholder ?? ""),
  );
  if (paymentFields.length > 0) {
    out.score += 0.40;
    out.signals.push(`payment fields: ${paymentFields.length}`);
  }

  // URL pathname signal — catches checkout pages with iframe-embedded
  // payment fields (Stripe, PayPal) that don't appear in our forms array.
  if (url) {
    try {
      const pathname = new URL(url).pathname;
      if (CHECKOUT_URL_RE.test(pathname)) {
        out.score += 0.25;
        out.signals.push("checkout/payment URL");
      }
    } catch {
      // malformed URL — skip signal
    }
  }

  // Checkout-related headings
  const hasCheckoutHeading = (snapshot.headings ?? []).some((h) =>
    CHECKOUT_HEADING_RE.test(h),
  );
  if (hasCheckoutHeading) {
    out.score += 0.20;
    out.signals.push("checkout heading");
  }

  // Pay/Place order button
  const payBtn = (snapshot.elements ?? []).find(
    (el) => PAYMENT_BUTTON_RE.test(el.text),
  );
  if (payBtn) {
    out.score += 0.20;
    out.signals.push(`pay button: "${payBtn.text}"`);
  }

  // Payment iframes mentioned in body
  if (/stripe|braintree|adyen|paypal/i.test(snapshot.bodyText ?? "")) {
    out.score += 0.15;
    out.signals.push("payment provider in body text");
  }
}

function scoreQuiz(
  snapshot: PageSnapshot,
  out: { score: number; signals: string[] },
  url?: string,
): void {
  // Progress indicator
  const allText = [
    snapshot.bodyText ?? "",
    ...(snapshot.headings ?? []),
  ].join(" ");
  if (PROGRESS_RE.test(allText)) {
    out.score += 0.35;
    out.signals.push("progress indicator");
  }

  // 2-8 short-label buttons without external href (option buttons).
  // Includes <a> tags with hash/internal hrefs — SPA quiz frameworks
  // (makeheadway, etc.) often render quiz options as <a> tags.
  // Exclude cookie/consent dialog buttons.
  const optionButtons = (snapshot.elements ?? []).filter(
    (el) =>
      (el.tag === "button" ||
        el.tag === "div" ||
        el.tag === "label" ||
        el.tag === "span" ||
        el.tag === "a") &&
      (!el.href || el.href === "#" || el.href.startsWith("javascript:")) &&
      el.text.length > 0 &&
      el.text.length <= 60 &&
      !CONTINUE_NEXT_RE.test(el.text.trim()) &&
      !COOKIE_CONSENT_TEXT_RE.test(el.text.trim()),
  );
  if (optionButtons.length >= 2 && optionButtons.length <= 8) {
    out.score += 0.30;
    out.signals.push(`${optionButtons.length} option buttons`);
  }

  // Question heading — ends with "?" or is a directive quiz prompt
  // ("Select your gender", "Choose your plan"). Keep narrow to avoid
  // false-positiving marketing headlines like "What are the benefits...".
  const QUIZ_HEADING_RE = /\?$|^(select|choose|pick)\s+(your|a|an|the)\b/i;
  const hasQuestion = (snapshot.headings ?? []).some((h) =>
    QUIZ_HEADING_RE.test(h.trim()),
  );
  if (hasQuestion) {
    out.score += 0.20;
    out.signals.push("question heading");
  }

  // Single continue/next button
  const continueBtn = (snapshot.elements ?? []).find(
    (el) => CONTINUE_NEXT_RE.test(el.text.trim()),
  );
  if (continueBtn) {
    out.score += 0.15;
    out.signals.push(`continue button: "${continueBtn.text}"`);
  }

  // Quiz keyword in body text or headings ("3-minute quiz", "Take our quiz", etc.)
  if (QUIZ_KEYWORD_RE.test(allText)) {
    out.score += 0.15;
    out.signals.push("quiz keyword in text");
  }

  // URL pathname contains /quiz, /survey, or /onboarding
  if (url) {
    try {
      const pathname = new URL(url).pathname;
      if (QUIZ_URL_RE.test(pathname)) {
        out.score += 0.15;
        out.signals.push("quiz/survey URL");
      }
    } catch {
      // malformed URL — skip signal
    }
  }
}

function scoreForm(
  snapshot: PageSnapshot,
  out: { score: number; signals: string[] },
): void {
  // Form with text/email/tel fields
  const allFields = (snapshot.forms ?? []).flatMap((f) => f.fields ?? []);
  const inputFields = allFields.filter(
    (f) =>
      f.tag === "input" &&
      (f.type === "text" ||
        f.type === "email" ||
        f.type === "tel" ||
        f.type === "password" ||
        f.type === null),
  );
  if (inputFields.length > 0) {
    out.score += 0.35;
    out.signals.push(`${inputFields.length} input fields`);
  }

  // Fields matching common names
  const knownNames = /email|name|phone|first|last|address|zip|postal/i;
  const namedFields = inputFields.filter(
    (f) =>
      knownNames.test(f.name ?? "") || knownNames.test(f.placeholder ?? ""),
  );
  if (namedFields.length > 0) {
    out.score += 0.25;
    out.signals.push(`${namedFields.length} named fields`);
  }

  // Submit button
  const hasSubmit = (snapshot.forms ?? []).some((f) => f.submitSelector !== null);
  if (hasSubmit) {
    out.score += 0.20;
    out.signals.push("submit button");
  }
}

function scorePricing(
  snapshot: PageSnapshot,
  out: { score: number; signals: string[] },
): void {
  // Price patterns in body
  if (PRICE_RE.test(snapshot.bodyText ?? "")) {
    out.score += 0.35;
    out.signals.push("price pattern in body");
  }

  // Pricing heading
  const hasPricingHeading = (snapshot.headings ?? []).some((h) =>
    PRICING_HEADING_RE.test(h),
  );
  if (hasPricingHeading) {
    out.score += 0.30;
    out.signals.push("pricing heading");
  }

  // Buy/subscribe buttons
  const buyBtn = (snapshot.elements ?? []).find((el) =>
    BUY_SUBSCRIBE_RE.test(el.text),
  );
  if (buyBtn) {
    out.score += 0.15;
    out.signals.push(`buy button: "${buyBtn.text}"`);
  }
}

function scoreInterstitial(
  snapshot: PageSnapshot,
  out: { score: number; signals: string[] },
): void {
  // Very few interactive elements
  const interactiveCount = (snapshot.elements ?? []).length;
  if (interactiveCount <= 3) {
    out.score += 0.30;
    out.signals.push(`only ${interactiveCount} elements`);
  }

  // Single continue/ok/got-it button
  const singleBtn = (snapshot.elements ?? []).filter(
    (el) => /^(continue|got\s*it|ok|i\s*understand|dismiss|close|next)$/i.test(el.text.trim()),
  );
  if (singleBtn.length === 1) {
    out.score += 0.35;
    out.signals.push(`single dismissal button: "${singleBtn[0]!.text}"`);
  }

  // Short body text
  if ((snapshot.bodyText ?? "").length < 200) {
    out.score += 0.15;
    out.signals.push("short body text");
  }
}

function scoreLanding(
  snapshot: PageSnapshot,
  out: { score: number; signals: string[] },
): void {
  // Long body text
  if ((snapshot.bodyText ?? "").length > 400) {
    out.score += 0.15;
    out.signals.push("long body text");
  }

  // CTA buttons
  const CTA_RE = /\b(start|begin|get\s*started|try|sign\s*up|learn\s*more|shop|explore|discover)\b/i;
  const ctaButtons = (snapshot.elements ?? []).filter((el) =>
    CTA_RE.test(el.text),
  );
  if (ctaButtons.length > 0) {
    out.score += 0.20;
    out.signals.push(`${ctaButtons.length} CTA buttons`);
  }

  // Multiple headings
  if ((snapshot.headings ?? []).length >= 3) {
    out.score += 0.10;
    out.signals.push(`${snapshot.headings.length} headings`);
  }

  // Links
  if ((snapshot.links ?? []).length >= 5) {
    out.score += 0.10;
    out.signals.push(`${snapshot.links.length} links`);
  }
}

// ─── Login / signup (auth) page detection ───

/** Checkout-ish paths where checkout always wins over auth (guest+account
 *  checkouts often render a "create account" option with a password field). */
const CHECKOUT_PATH_RE = /\/(checkout|payment|cart|order)\b/i;
const SIGNUP_URL_RE =
  /\/(signup|sign-up|register|registration|create-account|join)\b/i;
const LOGIN_URL_RE = /\/(login|log-in|signin|sign-in|account\/login)\b/i;

const SIGNUP_TEXT_RE =
  /\b(sign\s*up|register|create\s*(an?\s*|your\s*)?account|join\s+(now|free|today))\b/i;
const LOGIN_TEXT_RE = /\b(log\s*in|sign\s*in|welcome\s*back)\b/i;

/**
 * Detect whether a page is a dedicated login or signup/registration page.
 *
 * These are conversion *dead-ends* for an automated crawler: signup forms
 * almost always gate on a captcha or email verification we can't pass, and
 * login requires existing credentials. The crawl captures such a page as a
 * funnel state but never fills/submits it, and explores it LAST so the
 * purchase path is found first.
 *
 * Returns "login" | "signup" | null. A page is auth iff:
 *   - the URL pathname matches a login/signup path (the strong, primary
 *     signal — covers the overwhelming majority of real auth pages), OR
 *   - it has a password field AND an auth-related HEADING.
 *
 * The heading requirement is deliberate and load-bearing: many marketing /
 * landing / funnel pages embed a HIDDEN login form in the nav (a stray
 * `input[type=password]`), so a password field alone is NOT sufficient — a
 * dedicated auth page also titles itself "Sign in" / "Create account" in its
 * headings, whereas a content page's headings are marketing copy. Without
 * this guard, the detector false-positives on landing pages and truncates
 * the whole crawl (regression observed on perfectbody.me `/myplan`).
 *
 * Checkout-ish URLs always win (return null) so a guest+account checkout
 * isn't mistaken for a signup page.
 *
 * Pure function — exported for unit testing.
 */
export function detectAuthPage(
  snapshot: PageSnapshot,
  url?: string,
): "login" | "signup" | null {
  // URL signal (strongest, primary)
  if (url) {
    try {
      const pathname = new URL(url).pathname;
      if (CHECKOUT_PATH_RE.test(pathname)) return null; // checkout wins
      if (SIGNUP_URL_RE.test(pathname)) return "signup";
      if (LOGIN_URL_RE.test(pathname)) return "login";
    } catch {
      // malformed URL — fall through to DOM signal
    }
  }

  // DOM signal (conservative): a password field is necessary but NOT
  // sufficient — landing pages embed hidden login widgets. Require an
  // auth-related heading too.
  const allFields = (snapshot.forms ?? []).flatMap((f) => f.fields ?? []);
  const hasPasswordField =
    allFields.some((f) => f.type === "password") ||
    (snapshot.elements ?? []).some(
      (el) => el.tag === "input" && el.type === "password",
    );
  if (!hasPasswordField) return null;

  const headingText = (snapshot.headings ?? []).join(" ");
  if (SIGNUP_TEXT_RE.test(headingText)) return "signup";
  if (LOGIN_TEXT_RE.test(headingText)) return "login";

  // Password field but no auth heading — almost certainly a hidden nav login
  // form on a content page, not a dedicated auth page. Do NOT bail.
  return null;
}

// ─── Quiz subtype detection ───

function detectQuizSubType(
  snapshot: PageSnapshot,
): PageClassification["subType"] {
  // Check for email field
  const allFields = (snapshot.forms ?? []).flatMap((f) => f.fields ?? []);
  const hasEmail = allFields.some(
    (f) =>
      f.type === "email" ||
      /email/i.test(f.name ?? "") ||
      /email/i.test(f.placeholder ?? ""),
  );
  if (hasEmail) return "email-capture";

  // Check for checkboxes
  const hasCheckboxes = (snapshot.elements ?? []).some(
    (el) =>
      el.tag === "input" &&
      (el.type === "checkbox" || el.type === "radio"),
  );
  if (hasCheckboxes) return "multi-select";

  // Check for text inputs (not in forms with many fields — that's a form page)
  const textInputs = allFields.filter(
    (f) =>
      f.tag === "input" &&
      (f.type === "text" || f.type === "number" || f.type === null),
  );
  if (textInputs.length >= 1 && textInputs.length <= 3) return "text-input";

  // Default: option buttons = single-select
  return "single-select";
}
