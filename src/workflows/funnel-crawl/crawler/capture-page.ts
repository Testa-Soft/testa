import type { Page } from "playwright";
import {
  hashPageContent,
  prepareForScreenshot,
} from "../browser/page-utils.js";
import { captureFullPage } from "../browser/page-capture.js";
import { detectSections } from "../browser/sections.js";
import { captureSectionScreenshots } from "../browser/capture-sections.js";
import { urlToSlug, labelToSlug } from "../storage/slug.js";
import type { RawPageRecord, RawSectionRecord } from "../schemas.js";
import type { CrawlSession } from "./crawl-session.js";
import type { ScreenshotStore } from "../storage/screenshot-store.js";
import type { CrawlerLogger } from "../types.js";

export interface CapturePageOptions {
  readonly page: Page;
  readonly store: ScreenshotStore;
  readonly session: CrawlSession;
  readonly logger: CrawlerLogger;
  readonly config: {
    readonly viewportWidth: number;
    readonly viewportHeight: number;
  };
  readonly pageType: string;
  readonly isTerminal: boolean;
  readonly reasoning: string;
}

export interface CaptureResult {
  readonly captured: boolean;
  readonly alreadyCaptured: boolean;
  readonly capReached: boolean;
  readonly pageSeq?: number;
  readonly url?: string;
  readonly title?: string;
  readonly sectionCount?: number;
  readonly screenshotPath?: string;
  readonly capStats?: {
    readonly pagesCaptured: number;
    readonly pagesRemaining: number;
    readonly terminalsFound: number;
    readonly maxPages: number;
  };
}

/**
 * Capture a full-page screenshot plus per-section screenshots and record
 * the page in the crawl session. Extracted from take-screenshot tool so
 * both the tool wrapper and the heuristic crawl loop can share this logic.
 *
 * Returns early with `capReached` or `alreadyCaptured` when appropriate.
 */
export async function capturePage(opts: CapturePageOptions): Promise<CaptureResult> {
  const { page, store, session, logger, config, pageType, isTerminal, reasoning } = opts;

  if (session.hasReachedPageCap()) {
    const stats = session.getStats();
    return {
      captured: false,
      alreadyCaptured: false,
      capReached: true,
      capStats: stats,
    };
  }

  const url = page.url();
  const hash = await hashPageContent(page);

  if (!session.canScreenshot(url, hash)) {
    return { captured: false, alreadyCaptured: true, capReached: false };
  }

  await prepareForScreenshot(page);

  // Wait for at least one visible content element (catches SPA transitions
  // where the DOM is empty during page swap)
  await page
    .waitForSelector("h1, h2, h3, h4, p, img, form, button", { timeout: 3000 })
    .catch(() => {});

  // Full-page screenshot. `captureFullPage` scrolls to the top and parks
  // bottom-anchored fixed chrome (sticky add-to-cart bars, chat bubbles) on
  // the document's bottom edge for the duration of the shot, then reverts —
  // otherwise Chromium paints them at `y = viewportHeight`, mid-document.
  const fullBuffer = await captureFullPage(page, {
    type: "jpeg",
    quality: 80,
  });

  const pageSeq = session.nextPageSeq();
  const pageSlug = urlToSlug(url);
  const fullRef = await store.writeFullPage(pageSeq, pageSlug, fullBuffer);

  session.recordScreenshot(url, hash);
  session.markUrlVisited(url);

  // Check for URL drift (scroll-triggered navigation during screenshot)
  const urlAfterScreenshot = page.url();
  const urlDrifted = urlAfterScreenshot !== url;
  if (urlDrifted) {
    logger.warning(`URL drifted: "${url}" → "${urlAfterScreenshot}" — skipping sections`);
  }

  // Per-section screenshots (best-effort, skip if URL drifted)
  const sections: RawSectionRecord[] = [];
  if (!urlDrifted) {
    try {
      const sectionInfos = await detectSections(page);
      const sectionCapture = await captureSectionScreenshots(
        page,
        sectionInfos,
        {
          viewportWidth: config.viewportWidth,
          viewportHeight: config.viewportHeight,
        },
      );

      for (let i = 0; i < sectionCapture.results.length; i++) {
        const cap = sectionCapture.results[i]!;
        const secSeq = i + 1;
        const secSlug = labelToSlug(cap.info.label);
        const secRef = await store.writeSection(
          pageSeq,
          pageSlug,
          secSeq,
          secSlug,
          cap.buffer,
        );

        sections.push({
          seq: secSeq,
          slug: secSlug,
          label: cap.info.label,
          tag: cap.info.tag,
          role: cap.info.role,
          headingText: cap.info.headingText,
          bounds: cap.capturedBounds,
          elementCount: cap.info.elementCount,
          screenshotPath: secRef.relativePath,
          screenshotAbsolutePath: secRef.absolutePath,
          sizeBytes: secRef.sizeBytes,
        });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.warning(`Section capture failed for page ${pageSeq}: ${msg}`);
    }
  }

  // Build page record — use original URL for title fallback if drifted
  const title = await page.title();
  const parsedUrl = new URL(url);
  const pathString =
    parsedUrl.hostname +
    (parsedUrl.pathname === "/" ? "" : parsedUrl.pathname);

  const record: RawPageRecord = {
    seq: pageSeq,
    url,
    title,
    pageType,
    pathString,
    depth: 0,
    isTerminal,
    reasoning: reasoning || `Captured page ${pageSeq}`,
    fullPageScreenshot: fullRef.relativePath,
    fullPageScreenshotAbsolutePath: fullRef.absolutePath,
    fullPageSizeBytes: fullRef.sizeBytes,
    sections,
    actions: [],
    capturedAt: new Date().toISOString(),
  };

  session.addPage(record);

  logger.info(
    `Page ${pageSeq}: ${title} — ${sections.length} sections captured`,
  );

  return {
    captured: true,
    alreadyCaptured: false,
    capReached: false,
    pageSeq,
    url,
    title,
    sectionCount: sections.length,
    screenshotPath: fullRef.relativePath,
  };
}
