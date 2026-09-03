import type { Page } from "playwright";

/**
 * Relocate viewport-fixed chrome (sticky add-to-cart bars, cookie bars,
 * chat bubbles, "back to top" buttons) so it lands on the DOCUMENT edge
 * in a `fullPage` screenshot instead of floating in the middle of it.
 *
 * ## Why this is needed
 *
 * Chromium captures a full-page screenshot with `captureBeyondViewport`:
 * the clip is expanded to the whole document, but `position: fixed`
 * elements are still painted ONCE, at their position relative to the
 * *viewport* — i.e. relative to the current scroll offset. Consequences:
 *
 * - A `bottom: 0` sticky bar paints with its bottom edge at
 *   `y = viewportHeight`. On a 1926px-tall product page captured at
 *   390x844 that is y≈844 — dead centre, occluding the variant picker
 *   and quantity stepper (observed on onprotein.co, audit 52lx752u…).
 * - A fixed header paints at `y = scrollY`. If the page happens to be
 *   scrolled when we capture (a prior section-capture pass, or an
 *   in-place SPA step), the header lands mid-document too.
 *
 * ## How it's fixed
 *
 * 1. Scroll to the top, so top-anchored chrome paints at `y = 0`.
 * 2. Shift bottom-anchored fixed elements down by `docHeight - viewportHeight`
 *    using the standalone CSS `translate` property. The element stays
 *    `position: fixed`, so its layout and width are untouched — only its
 *    paint offset moves. `translate` is a separate property from
 *    `transform`, so slide-in animations built on `transform` survive.
 *
 * Both steps are REVERTED by {@link restoreFixedOverlays} the moment the
 * screenshot is taken, so the interaction surface the crawler clicks on is
 * byte-for-byte what it was before (invariant: never leave the live DOM in
 * a capture-only state — that is what broke bioma's quiz layout before).
 *
 * Full-viewport overlays are deliberately left alone: an interstitial that
 * covers the whole screen reads correctly as the page's top screen, and
 * pushing it to the document bottom would misrepresent it.
 *
 * The DOM work is split measure → plan → apply so that *which* overlays
 * move is decided by the pure, unit-tested {@link planFixedOverlayShift}
 * rather than inside an untestable `page.evaluate` body.
 */

/** Marks measured candidates so the apply/restore passes can find them again. */
const INDEX_ATTR = "data-testa-fixed-idx";

/** Stashes the original inline `translate` so the shift is reversible. */
const SHIFT_ATTR = "data-testa-fixed-shift";

/** Elements taller than this fraction of the viewport are full-screen overlays. */
const OVERLAY_HEIGHT_RATIO = 0.6;

/**
 * An element whose vertical centre sits below this fraction of the viewport
 * is treated as bottom-anchored. Sticky bars, chat bubbles and back-to-top
 * buttons all live here; mid-viewport rails (vertical share bars) do not and
 * are left where they are.
 */
const BOTTOM_ANCHOR_RATIO = 0.6;

/** A visible `position: fixed` element, measured at scroll offset 0. */
export interface FixedOverlayCandidate {
  /** Document-order index, and the value of its `data-testa-fixed-idx`. */
  readonly index: number;
  /** Viewport-relative top edge (page is at scroll 0 when measured). */
  readonly top: number;
  readonly height: number;
  /** Index of the nearest ancestor that is itself a candidate, if any. */
  readonly ancestorIndex: number | null;
}

export interface FixedOverlayMeasurement {
  readonly viewportHeight: number;
  readonly docHeight: number;
  /** Scroll offset the page had before we forced it to the top. */
  readonly previousScrollY: number;
  readonly candidates: readonly FixedOverlayCandidate[];
}

export interface FixedOverlayShiftPlan {
  /** Vertical distance to move bottom-anchored chrome, in CSS px. */
  readonly shiftPx: number;
  /** Candidate indices to move. */
  readonly indices: readonly number[];
}

/** Handle returned by {@link shiftFixedOverlaysForFullPage}. */
export interface FixedOverlayShift {
  readonly shifted: number;
  readonly previousScrollY: number;
  readonly docHeight: number;
}

/**
 * Decide which measured overlays should be pushed to the document bottom.
 *
 * Pure. Skips full-viewport interstitials, anything anchored above the
 * viewport's lower band, and descendants of an already-selected element
 * (the ancestor's `translate` already carries them; shifting both would
 * move them twice as far).
 */
export function planFixedOverlayShift(
  measurement: FixedOverlayMeasurement,
): FixedOverlayShiftPlan {
  const { viewportHeight, docHeight, candidates } = measurement;
  const shiftPx = docHeight - viewportHeight;

  // Page fits in one viewport — fixed chrome is already on the right edge.
  if (shiftPx <= 1 || viewportHeight <= 0) {
    return { shiftPx: 0, indices: [] };
  }

  const selected = new Set<number>();

  // Candidates arrive in document order, so an ancestor is always seen
  // before its descendants and the ancestor chain is fully resolved here.
  for (const candidate of candidates) {
    if (candidate.height > viewportHeight * OVERLAY_HEIGHT_RATIO) continue;
    const centre = candidate.top + candidate.height / 2;
    if (centre < viewportHeight * BOTTOM_ANCHOR_RATIO) continue;
    if (hasSelectedAncestor(candidate, candidates, selected)) continue;
    selected.add(candidate.index);
  }

  return { shiftPx, indices: [...selected] };
}

function hasSelectedAncestor(
  candidate: FixedOverlayCandidate,
  candidates: readonly FixedOverlayCandidate[],
  selected: ReadonlySet<number>,
): boolean {
  const byIndex = new Map(candidates.map((c) => [c.index, c] as const));
  let ancestorIndex = candidate.ancestorIndex;
  while (ancestorIndex !== null) {
    if (selected.has(ancestorIndex)) return true;
    ancestorIndex = byIndex.get(ancestorIndex)?.ancestorIndex ?? null;
  }
  return false;
}

/**
 * Scroll to the top and measure every visible `position: fixed` element,
 * tagging each with `data-testa-fixed-idx` so the apply pass can find it.
 */
async function measureFixedOverlays(
  page: Page,
): Promise<FixedOverlayMeasurement | null> {
  return page
    .evaluate((indexAttr) => {
      const previousScrollY = window.scrollY;

      // Force an instant jump — `scroll-behavior: smooth` would still be
      // animating when the screenshot fires and leave the header mid-page.
      const rootStyle = document.documentElement.style;
      const previousBehavior = rootStyle.scrollBehavior;
      rootStyle.scrollBehavior = "auto";
      window.scrollTo(0, 0);
      rootStyle.scrollBehavior = previousBehavior;

      const candidates: Array<{
        index: number;
        top: number;
        height: number;
        ancestorIndex: number | null;
      }> = [];

      let index = 0;
      for (const el of document.querySelectorAll<HTMLElement>("body *")) {
        const style = window.getComputedStyle(el);
        if (style.position !== "fixed") continue;
        if (style.display === "none" || style.visibility === "hidden") continue;
        if (parseFloat(style.opacity || "1") === 0) continue;

        const rect = el.getBoundingClientRect();
        if (rect.width < 1 || rect.height < 1) continue;

        const ancestor = el.parentElement?.closest(`[${indexAttr}]`) ?? null;
        const ancestorRaw = ancestor?.getAttribute(indexAttr);
        const ancestorIndex =
          ancestorRaw === null || ancestorRaw === undefined
            ? null
            : Number(ancestorRaw);

        el.setAttribute(indexAttr, String(index));
        candidates.push({
          index,
          top: rect.top,
          height: rect.height,
          ancestorIndex,
        });
        index++;
      }

      return {
        viewportHeight: window.innerHeight,
        docHeight: Math.max(
          document.documentElement.scrollHeight,
          document.documentElement.offsetHeight,
          document.body?.scrollHeight ?? 0,
        ),
        previousScrollY,
        candidates,
      };
    }, INDEX_ATTR)
    .catch(() => null);
}

/** Apply the planned shift and drop the index markers we no longer need. */
async function applyFixedOverlayShift(
  page: Page,
  plan: FixedOverlayShiftPlan,
): Promise<void> {
  await page
    .evaluate(
      ({ indexAttr, shiftAttr, indices, shiftPx }) => {
        const wanted = new Set(indices);
        for (const el of document.querySelectorAll<HTMLElement>(
          `[${indexAttr}]`,
        )) {
          const index = Number(el.getAttribute(indexAttr));
          el.removeAttribute(indexAttr);
          if (!wanted.has(index)) continue;
          el.setAttribute(shiftAttr, el.style.translate || "");
          el.style.translate = `0 ${shiftPx}px`;
        }
      },
      {
        indexAttr: INDEX_ATTR,
        shiftAttr: SHIFT_ATTR,
        indices: [...plan.indices],
        shiftPx: plan.shiftPx,
      },
    )
    .catch(() => {});
}

/**
 * Prepare fixed chrome for a `fullPage` screenshot. Call immediately before
 * `page.screenshot({ fullPage: true })` and hand the result to
 * {@link restoreFixedOverlays} immediately after — or just use
 * `captureFullPage()` in `page-capture.ts`, which pairs them for you.
 */
export async function shiftFixedOverlaysForFullPage(
  page: Page,
): Promise<FixedOverlayShift> {
  const measurement = await measureFixedOverlays(page);
  if (!measurement) {
    return { shifted: 0, previousScrollY: 0, docHeight: 0 };
  }

  const plan = planFixedOverlayShift(measurement);
  await applyFixedOverlayShift(page, plan);

  // Let the relocated elements paint before the capture reads pixels.
  if (plan.indices.length > 0) {
    await page.waitForTimeout(60);
  }

  return {
    shifted: plan.indices.length,
    previousScrollY: measurement.previousScrollY,
    docHeight: measurement.docHeight,
  };
}

/**
 * Undo {@link shiftFixedOverlaysForFullPage}: restore every shifted
 * element's original inline `translate` and put the scroll position back
 * where the crawler left it.
 */
export async function restoreFixedOverlays(
  page: Page,
  shift: FixedOverlayShift,
): Promise<void> {
  await page
    .evaluate(
      ({ shiftAttr, indexAttr, scrollY }) => {
        for (const el of document.querySelectorAll<HTMLElement>(
          `[${shiftAttr}]`,
        )) {
          // An empty stash means there was no inline translate — assigning
          // "" removes the inline declaration and lets the stylesheet win.
          el.style.translate = el.getAttribute(shiftAttr) || "";
          el.removeAttribute(shiftAttr);
        }
        // Belt and braces: a failed apply pass could leave markers behind.
        for (const el of document.querySelectorAll(`[${indexAttr}]`)) {
          el.removeAttribute(indexAttr);
        }
        if (window.scrollY !== scrollY) {
          const rootStyle = document.documentElement.style;
          const previousBehavior = rootStyle.scrollBehavior;
          rootStyle.scrollBehavior = "auto";
          window.scrollTo(0, scrollY);
          rootStyle.scrollBehavior = previousBehavior;
        }
      },
      { shiftAttr: SHIFT_ATTR, indexAttr: INDEX_ATTR, scrollY: shift.previousScrollY },
    )
    .catch(() => {});
}
