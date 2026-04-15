import type { Page } from "playwright";
import type { SectionInfo } from "../types.js";

/**
 * Rectangle describing what was actually captured for a section. Always
 * spans the full viewport width — only the Y range comes from the
 * section's detected bounds. See the "full-width horizontal slice" and
 * "scroll-into-view" comments in `captureSectionScreenshots` for the
 * rationale.
 */
export interface CapturedBounds {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** One successful section capture. */
export interface SectionCaptureResult {
  readonly info: SectionInfo;
  readonly capturedBounds: CapturedBounds;
  readonly buffer: Buffer;
}

export interface CaptureSectionsResult {
  readonly results: readonly SectionCaptureResult[];
  readonly droppedCount: number;
}

export interface CaptureSectionsOptions {
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly jpegQuality?: number;
  readonly scrollSettleMs?: number;
  readonly minSectionSide?: number;
  readonly maxSections?: number;
  readonly singleSectionTimeoutMs?: number;
  /**
   * Maximum number of viewport-sized slices emitted for a single
   * detected section. Tall sections (hero stacks, pinned scroll-linked
   * sequences, very long product cards) are cut into up to this many
   * viewport-height chunks so each captured image can commit its own
   * slice of scroll-linked animation state. Each slice is captured with
   * the same "scroll the slice center into the viewport + take a
   * viewport-relative clip" pattern the short-section path uses, which
   * is the only way GSAP ScrollTrigger, `animation-timeline: view()`,
   * and sticky cross-fades render correctly. Defaults to 4 (so a
   * section up to ~4× viewport tall is captured fully).
   */
  readonly maxSlicesPerSection?: number;
}

const DEFAULT_JPEG_QUALITY = 85;
const DEFAULT_SCROLL_SETTLE_MS = 150;
const DEFAULT_MIN_SECTION_SIDE = 8;
const DEFAULT_MAX_SECTIONS = 30;
const DEFAULT_SINGLE_SECTION_TIMEOUT_MS = 8_000;
const DEFAULT_MAX_SLICES_PER_SECTION = 4;

/**
 * Sequentially captures each detected section with a "scroll-into-view
 * + clipped screenshot" pattern. This is the only way to get correct
 * output on modern marketing pages where a lot of content is rendered
 * by scroll-linked effects — GSAP ScrollTrigger, CSS `animation-timeline:
 * view()`, word-by-word text highlights, parallax, carousels that
 * advance on scroll, sticky cross-fades, etc. All of those bind their
 * rendered state to the current scroll position. A single full-page
 * screenshot at the top of the document captures every such section in
 * its "untriggered" state, which is why "At Holo we're revolutionizing…"
 * rendered as gray-faded placeholder text in earlier runs.
 *
 * For each detected section we:
 *   1. Clamp the section's Y range to the document bounds.
 *   2. If the clamped section fits in one viewport → 1 capture.
 *      If it's taller → slice it into up to `maxSlicesPerSection`
 *      viewport-height chunks, and capture each one separately. This
 *      is what a sticky pinned section with N cross-fading text slides
 *      needs — each slide gets its own "committed" scroll position and
 *      its own captured frame.
 *   3. Per slice: scroll so the slice's center sits in the viewport
 *      center, wait a short settle, take a viewport-relative clip.
 *   4. Name each slice: the first slice keeps the section's original
 *      label, slices 2+ get a ` part N` suffix so the downstream slug
 *      builder differentiates them automatically without any schema
 *      change.
 *
 * Every slice is isolated in a try/catch so one bad slice never fails
 * the batch. The caller wraps this in `withTimeout` to defend against
 * pathological stalls.
 *
 * Trade-off vs the previous "one full-page PNG + parallel sharp crops"
 * path: this is sequential (one Playwright screenshot per slice) so
 * it's slower — but correctness > speed for scroll-animated content.
 */
export async function captureSectionScreenshots(
  page: Page,
  sections: readonly SectionInfo[],
  opts: CaptureSectionsOptions,
): Promise<CaptureSectionsResult> {
  const jpegQuality = opts.jpegQuality ?? DEFAULT_JPEG_QUALITY;
  const scrollSettleMs = opts.scrollSettleMs ?? DEFAULT_SCROLL_SETTLE_MS;
  const minSectionSide = opts.minSectionSide ?? DEFAULT_MIN_SECTION_SIDE;
  const maxSections = opts.maxSections ?? DEFAULT_MAX_SECTIONS;
  const singleSectionTimeoutMs =
    opts.singleSectionTimeoutMs ?? DEFAULT_SINGLE_SECTION_TIMEOUT_MS;
  const maxSlicesPerSection = Math.max(
    1,
    opts.maxSlicesPerSection ?? DEFAULT_MAX_SLICES_PER_SECTION,
  );
  const { viewportWidth, viewportHeight } = opts;

  if (sections.length === 0) {
    return { results: [], droppedCount: 0 };
  }

  const capped = sections.slice(0, maxSections);

  // Fetch the current document height once so we can clamp every clip
  // rect without risking a Playwright "clip is out of page bounds"
  // throw mid-batch.
  const docHeight = await page
    .evaluate(() =>
      Math.max(
        document.documentElement.scrollHeight,
        document.body?.scrollHeight ?? 0,
        document.documentElement.clientHeight,
      ),
    )
    .catch(() => 0);

  if (docHeight <= 0) {
    return { results: [], droppedCount: capped.length };
  }

  const results: SectionCaptureResult[] = [];
  let droppedCount = 0;
  const maxScrollTop = Math.max(0, docHeight - viewportHeight);

  for (const info of capped) {
    const { y, height } = info.bounds;

    const clampedTop = Math.max(0, Math.min(Math.floor(y), docHeight));
    const rawBottom = Math.floor(y + height);
    const docClampedBottom = Math.max(0, Math.min(rawBottom, docHeight));
    const docClampedHeight = Math.max(0, docClampedBottom - clampedTop);

    if (docClampedHeight < minSectionSide) {
      droppedCount++;
      continue;
    }

    // Sections up to 1 viewport → 1 slice. Taller sections get up to
    // `maxSlicesPerSection` slices, enough to cover roughly 4 viewports
    // of content by default. Anything beyond that is truncated (the
    // full-page artifact always exists alongside).
    const totalHeightToCover = Math.min(
      docClampedHeight,
      maxSlicesPerSection * viewportHeight,
    );
    const sliceCount = Math.max(
      1,
      Math.min(
        maxSlicesPerSection,
        Math.ceil(totalHeightToCover / viewportHeight),
      ),
    );

    for (let sliceIdx = 0; sliceIdx < sliceCount; sliceIdx++) {
      const sliceDocTop = clampedTop + sliceIdx * viewportHeight;
      const sliceDocBottom = Math.min(
        clampedTop + totalHeightToCover,
        sliceDocTop + viewportHeight,
      );
      const sliceDocHeight = sliceDocBottom - sliceDocTop;

      // Trailing sliver — don't emit a ~2px-tall artifact. Short
      // enough that losing it is the right call; the previous slice
      // already covers the interesting content.
      if (sliceDocHeight < minSectionSide) {
        break;
      }

      // The captured region is always in document coordinates and spans
      // the full viewport width — only the Y range comes from this slice.
      const capturedBounds: CapturedBounds = {
        x: 0,
        y: sliceDocTop,
        width: viewportWidth,
        height: sliceDocHeight,
      };

      try {
        // Scroll the slice so its center sits in the viewport center,
        // then take a VIEWPORT-RELATIVE clip. This is the only form of
        // clip that Playwright accepts on a regular (non-fullPage)
        // screenshot. Scroll-linked animations commit for this specific
        // scroll position, which is the whole reason we do per-slice
        // capture for tall sections.
        const rawScrollTarget =
          sliceDocTop + sliceDocHeight / 2 - viewportHeight / 2;
        const scrollTarget = Math.max(
          0,
          Math.min(rawScrollTarget, maxScrollTop),
        );

        await page.evaluate((top) => {
          window.scrollTo(0, top);
        }, scrollTarget);

        // Give scroll-linked animations a frame or two to commit.
        await page.waitForTimeout(scrollSettleMs);

        // Convert the document-coord slice top into a viewport-coord
        // clip Y. Clamped to [0, viewportHeight) so tiny rounding drifts
        // don't push us out of range.
        const viewportClipY = Math.max(
          0,
          Math.min(sliceDocTop - scrollTarget, viewportHeight - 1),
        );
        const viewportClipHeight = Math.max(
          1,
          Math.min(sliceDocHeight, viewportHeight - viewportClipY),
        );

        const buffer = await page.screenshot({
          type: "jpeg",
          quality: jpegQuality,
          clip: {
            x: 0,
            y: viewportClipY,
            width: viewportWidth,
            height: viewportClipHeight,
          },
          timeout: singleSectionTimeoutMs,
        });

        // First slice keeps the original label; subsequent slices get a
        // " part N" suffix so `labelToSlug` produces differentiated
        // slugs (e.g. "hero", "hero_part_2", "hero_part_3") without any
        // schema change downstream.
        const sliceInfo: SectionInfo =
          sliceIdx === 0
            ? info
            : { ...info, label: `${info.label} part ${sliceIdx + 1}` };

        results.push({ info: sliceInfo, capturedBounds, buffer });
      } catch {
        // Per-slice failure is isolated — count it and move on to the
        // next slice (or the next section).
        droppedCount++;
      }
    }
  }

  return { results, droppedCount };
}
