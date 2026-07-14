/// <reference lib="dom" />
/**
 * Pure link-extraction helper. Isolated from `page-utils.ts` so it can
 * be unit-tested against a jsdom `Document` without spinning up
 * Playwright.
 *
 * The in-browser version inside `extractPageSnapshot()`'s `page.evaluate`
 * closure MUST stay in sync with the logic in this file — Playwright
 * cannot reach out to imported module functions across the page-context
 * boundary, so the loop is duplicated at the call site. Tests here gate
 * the canonical spec; keep the two in step when either side changes.
 *
 * Contract:
 * - Returns up to `maxLinks` same-origin `<a href>` links with readable
 *   text (<=100 chars), deduped by href
 * - **Does NOT filter by visibility** — hidden same-origin links inside
 *   collapsed SPA nav are valid branch candidates because click-time
 *   navigation still follows the href. Dropping `isVisible` is the
 *   specific link-starvation fix that ships in this refactor.
 * - Populates `linkStats` counters for diagnostic logging
 */
import type { PageSnapshotLink, PageSnapshotLinkStats } from "../types.js";

export interface ExtractLinksResult {
  readonly links: readonly PageSnapshotLink[];
  readonly stats: PageSnapshotLinkStats;
}

export interface ExtractLinksOptions {
  readonly maxLinks?: number;
  readonly getVisibleText?: (el: Element) => string;
  readonly buildSelector?: (el: Element) => string;
  readonly isAboveFold?: (el: Element) => boolean;
  readonly isVisible?: (el: Element) => boolean;
}

const DEFAULT_MAX_LINKS = 60;
const MAX_TEXT_LENGTH = 100;
const TEXT_SLICE_LENGTH = 80;

function defaultGetVisibleText(el: Element): string {
  const e = el as HTMLElement;
  return (e.innerText || e.textContent || "").trim();
}

function defaultBuildSelector(el: Element): string {
  const htmlEl = el as HTMLElement;
  // getAttribute, not .id — a control named "id" can clobber the property.
  const idAttr = htmlEl.getAttribute("id");
  if (idAttr) {
    return `#${escapeCssIdent(idAttr)}`;
  }
  if (htmlEl.tagName === "A") {
    const href = htmlEl.getAttribute("href");
    if (
      href &&
      !href.startsWith("mailto:") &&
      !href.startsWith("tel:") &&
      href !== "#"
    ) {
      return `a[href="${escapeCssIdent(href)}"]`;
    }
  }
  return htmlEl.tagName.toLowerCase();
}

function escapeCssIdent(value: string): string {
  // Minimal escape for double quotes / backslashes in attribute selectors.
  // Browser `CSS.escape` handles more edge cases; jsdom doesn't always
  // expose it, so we fall back to a conservative manual escape.
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function defaultIsAboveFold(el: Element): boolean {
  const rect = el.getBoundingClientRect();
  const win = (el.ownerDocument?.defaultView ?? undefined) as
    | (Window & typeof globalThis)
    | undefined;
  const viewportHeight = win?.innerHeight ?? 1000;
  return rect.top < viewportHeight;
}

/**
 * Extract same-origin navigable links from a Document. Used by
 * `extractPageSnapshot` at runtime in the browser (logic inlined) and
 * by the jsdom test suite (this function called directly).
 */
export function extractLinksFromDocument(
  doc: Document,
  currentOrigin: string,
  currentHref: string,
  currentPath: string,
  options: ExtractLinksOptions = {},
): ExtractLinksResult {
  const maxLinks = options.maxLinks ?? DEFAULT_MAX_LINKS;
  const getVisibleText = options.getVisibleText ?? defaultGetVisibleText;
  const buildSelector = options.buildSelector ?? defaultBuildSelector;
  const isAboveFold = options.isAboveFold ?? defaultIsAboveFold;

  const links: PageSnapshotLink[] = [];
  const seenHrefs = new Set<string>();
  const allAnchors = doc.querySelectorAll("a[href]");

  let totalAnchors = 0;
  let sameOriginCount = 0;
  let visibleCount = 0;
  let capHit = false;

  for (const a of Array.from(allAnchors)) {
    totalAnchors++;

    const rawHref = (a as HTMLAnchorElement).getAttribute("href") || "";
    if (
      rawHref.startsWith("mailto:") ||
      rawHref.startsWith("tel:") ||
      rawHref.startsWith("javascript:")
    ) {
      continue;
    }

    let resolved: string;
    try {
      resolved = new URL(rawHref, currentHref).href;
    } catch {
      continue;
    }

    if (!resolved.startsWith(currentOrigin)) continue;
    if (resolved === currentHref) continue;

    let pathname: string;
    try {
      pathname = new URL(resolved).pathname;
    } catch {
      continue;
    }
    if (pathname === "/" && currentPath === "/") continue;

    sameOriginCount++;
    // Diagnostic-only: count how many same-origin anchors would have
    // been visible pre-refactor. Populated when caller provides an
    // `isVisible` hook (browser runtime does, jsdom tests omit).
    if (!options.isVisible || options.isVisible(a)) {
      visibleCount++;
    }

    // After this point, the anchor is a valid same-origin candidate.
    // If the collected-links bucket is full, record `capHit` and keep
    // scanning so the diagnostic counters reflect the whole document.
    if (links.length >= maxLinks) {
      capHit = true;
      continue;
    }

    if (seenHrefs.has(resolved)) continue;

    const text = getVisibleText(a);
    if (!text || text.length > MAX_TEXT_LENGTH) continue;

    // NOTE: Visibility check is intentionally NOT used as a filter —
    // hidden same-origin links inside collapsed nav or off-screen SPA
    // routes are still legitimate branch candidates because click-time
    // navigation follows the href regardless of CSS visibility at
    // snapshot time. The counter above is diagnostic only.

    seenHrefs.add(resolved);

    links.push({
      href: resolved,
      text: text.slice(0, TEXT_SLICE_LENGTH),
      selector: buildSelector(a),
      aboveFold: isAboveFold(a),
    });
  }

  return {
    links,
    stats: {
      totalAnchors,
      sameOriginCount,
      visibleCount,
      capHit,
    },
  };
}
