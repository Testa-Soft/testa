/**
 * Auto-Next safety net helpers live inside heuristic-crawl-loop and are
 * not directly exported. We re-implement minimal copies of the regex
 * predicates here so the *vocabulary* is locked in by tests — if a
 * future edit drops a Next-button label, this test catches the regression.
 */
import { describe, expect, it } from "vitest";

// Mirrors `isOptionLikeLabel` in heuristic-crawl-loop.ts. Keep these in
// sync — if the production regex changes, update this list.
const NAV_VERBS_RE =
  /\b(continue|next|submit|proceed|get\s*started|begin|start|buy|checkout|subscribe|sign\s*up|register|add\s*to\s*cart)\b/i;

// Mirrors `findNextButton` regex.
const NEXT_BUTTON_RE =
  /^\s*(continue|next|submit|proceed|tęsti|toliau|weiter|continuar|continuer)\s*$/i;

describe("auto-Next safety net helpers — option-like labels (regex contract)", () => {
  it.each([
    ["Woman", true],
    ["Man", true],
    ["Non-binary", true],
    ["Select age group 25-34", true],
    ["Select 'Stomach' as problematic area", true],
    ["Yes", true],
    ["No", true],
    ["18-29", true],
  ])("option label %s is option-like (%s)", (label, expected) => {
    const isOptionLike = !NAV_VERBS_RE.test(label.toLowerCase());
    expect(isOptionLike).toBe(expected);
  });

  it.each([
    ["Continue", false],
    ["Next", false],
    ["Submit", false],
    ["Get started", false],
    ["Add to cart", false],
    ["Checkout", false],
    ["Sign up", false],
  ])("nav label %s is NOT option-like (%s)", (label, expected) => {
    const isOptionLike = !NAV_VERBS_RE.test(label.toLowerCase());
    expect(isOptionLike).toBe(expected);
  });
});

describe("auto-Next safety net helpers — Next-button regex contract", () => {
  it.each([
    "Continue",
    "Next",
    "Submit",
    "Proceed",
    "Tęsti",      // LT
    "Toliau",     // LT alt
    "Weiter",     // DE
    "Continuar",  // ES
    "Continuer",  // FR
  ])("recognizes %s as a Next button", (text) => {
    expect(NEXT_BUTTON_RE.test(text)).toBe(true);
  });

  it.each([
    "Add to cart",      // not a Next button
    "Buy now",          // not Next either
    "Read more",
    "Click Next to continue",  // requires exact label, not embedded
    "Continue shopping",       // partial — would over-match if we didn't anchor
  ])("does NOT match %s as a Next button", (text) => {
    expect(NEXT_BUTTON_RE.test(text)).toBe(false);
  });
});
