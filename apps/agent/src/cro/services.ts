/**
 * CroServices — granular service layer exposing each CRO capability
 * as a standalone method.
 *
 * The AuditOrchestrator stays as-is for full-pipeline runs. This class
 * enables ad-hoc single-operation calls (capture a page, analyze a
 * screenshot, generate a variation) without the full audit overhead.
 *
 * Each method manages its own resources (browser launch/close for
 * capturePage, etc.). No shared mutable state between calls.
 */

import { chromium } from "playwright";
import { acquireBrowserSlot } from "../ai/browser-gate.js";
import type Anthropic from "@anthropic-ai/sdk";
import type { GoogleGenAI } from "@google/genai";

import { ScreenshotStore, resolveRunId } from "../workflows/funnel-crawl/storage/screenshot-store.js";
import { detectSections } from "../workflows/funnel-crawl/browser/sections.js";
import { captureSectionScreenshots } from "../workflows/funnel-crawl/browser/capture-sections.js";
import { captureFullPage } from "../workflows/funnel-crawl/browser/page-capture.js";
import { prepareForScreenshot } from "../workflows/funnel-crawl/browser/page-utils.js";
import { urlToSlug, labelToSlug } from "../workflows/funnel-crawl/storage/slug.js";

import { compressForAnalysisToTiles } from "./shared/image-compress.js";
import { VisualAnalyst, type VisualAnalystObservation } from "./agents/visual-analyst.js";
import { TestSynthesizer } from "./agents/test-synthesizer.js";
import { generateVariation as generateVariationImage, DEFAULT_VARIATION_MODEL } from "../workflows/variation-generator/gemini.js";

import type { AnalysisResult } from "./shared/types.js";

// ── Result types ──

export interface CapturePageResult {
  readonly runId: string;
  readonly url: string;
  readonly title: string;
  readonly fullPageScreenshot: {
    readonly absolutePath: string;
    readonly apiPath: string;
    readonly sizeBytes: number;
  };
  readonly sections: ReadonlyArray<{
    readonly label: string;
    readonly tag: string;
    readonly apiPath: string;
    readonly sizeBytes: number;
  }>;
}

export interface AnalyzeScreenshotResult {
  readonly observation: VisualAnalystObservation;
}

export interface AnalyzePagesResult {
  readonly observations: readonly VisualAnalystObservation[];
}

export interface GenerateVariationResult {
  readonly imageBase64: string;
  readonly hypothesis: string;
}

export interface SynthesizeTestsResult {
  readonly analysis: AnalysisResult;
}

// ── Service class ──

export class CroServices {
  private readonly gemini: GoogleGenAI;
  private readonly anthropic: Anthropic;

  constructor(options: {
    readonly gemini: GoogleGenAI;
    readonly anthropic: Anthropic;
  }) {
    this.gemini = options.gemini;
    this.anthropic = options.anthropic;
  }

  /**
   * Capture a single page: launch browser, navigate, screenshot, close.
   *
   * Returns screenshot URLs (full page + per-section) served by the API.
   */
  async capturePage(opts: {
    readonly url: string;
    readonly runId?: string;
    readonly name?: string;
    readonly viewportWidth?: number;
    readonly viewportHeight?: number;
    readonly captureSections?: boolean;
  }): Promise<CapturePageResult> {
    const viewportWidth = opts.viewportWidth ?? 1440;
    const viewportHeight = opts.viewportHeight ?? 1080;
    const captureSectionsFlag = opts.captureSections ?? true;

    const runId = await resolveRunId({
      name: opts.name,
      runId: opts.runId,
      fallbackId: `capture-${Date.now()}`,
    });

    const store = new ScreenshotStore(runId);
    await store.init();

    // Hold a global browser slot for the whole capture (launch → close).
    const releaseBrowserSlot = await acquireBrowserSlot();
    const browser = await chromium.launch({ headless: true }).catch((err) => {
      releaseBrowserSlot();
      throw err;
    });

    try {
      const context = await browser.newContext({
        viewport: { width: viewportWidth, height: viewportHeight },
        ignoreHTTPSErrors: true,
      });
      const page = await context.newPage();

      // Polyfill esbuild helpers (see crawler-invariants.md R6)
      await page.addInitScript(`
        if (typeof globalThis.__defProp === 'undefined') {
          globalThis.__defProp = Object.defineProperty;
        }
        if (typeof globalThis.__name === 'undefined') {
          globalThis.__name = function(target, value) {
            return Object.defineProperty(target, 'name', { value: value, configurable: true });
          };
        }
      `);

      await page.goto(opts.url, { waitUntil: "networkidle", timeout: 30_000 });
      await prepareForScreenshot(page);

      // Wait for visible content
      await page
        .waitForSelector("h1, h2, h3, h4, p, img, form, button", { timeout: 3000 })
        .catch(() => {});

      // Full-page screenshot — see `captureFullPage` for why fixed chrome
      // has to be relocated before Chromium paints the full document.
      const fullBuffer = await captureFullPage(page, {
        type: "jpeg",
        quality: 80,
      });

      const pageSlug = urlToSlug(opts.url);
      const fullRef = await store.writeFullPage(1, pageSlug, fullBuffer);

      const title = await page.title();

      // Per-section screenshots
      const sections: Array<{
        readonly label: string;
        readonly tag: string;
        readonly apiPath: string;
        readonly sizeBytes: number;
      }> = [];

      if (captureSectionsFlag) {
        try {
          const sectionInfos = await detectSections(page);
          const sectionCapture = await captureSectionScreenshots(page, sectionInfos, {
            viewportWidth,
            viewportHeight,
          });

          for (let i = 0; i < sectionCapture.results.length; i++) {
            const cap = sectionCapture.results[i]!;
            const secSeq = i + 1;
            const secSlug = labelToSlug(cap.info.label);
            const secRef = await store.writeSection(1, pageSlug, secSeq, secSlug, cap.buffer);

            sections.push({
              label: cap.info.label,
              tag: cap.info.tag,
              apiPath: secRef.apiPath,
              sizeBytes: secRef.sizeBytes,
            });
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          console.warn(`[cro-services] Section capture failed: ${msg}`);
        }
      }

      return {
        runId,
        url: opts.url,
        title,
        fullPageScreenshot: {
          absolutePath: fullRef.absolutePath,
          apiPath: fullRef.apiPath,
          sizeBytes: fullRef.sizeBytes,
        },
        sections,
      };
    } finally {
      await browser.close().catch(() => {});
      releaseBrowserSlot();
    }
  }

  /**
   * Analyze a single screenshot for CRO issues.
   *
   * Accepts a base64-encoded screenshot and returns structured observations.
   */
  async analyzeScreenshot(opts: {
    readonly url: string;
    readonly title: string;
    readonly pageType?: string;
    readonly screenshotBase64: string;
  }): Promise<AnalyzeScreenshotResult> {
    const analyst = new VisualAnalyst(this.anthropic);
    const tiles = await compressForAnalysisToTiles(
      Buffer.from(opts.screenshotBase64, "base64"),
    );

    const observation = await analyst.analyze(
      {
        url: opts.url,
        title: opts.title,
        pageType: opts.pageType ?? "landing",
        seq: 1,
      },
      tiles,
    );

    return { observation };
  }

  /**
   * Analyze multiple page screenshots with funnel context.
   *
   * The VisualAnalyst maintains memory across pages, so each analysis
   * benefits from context of previously analyzed pages.
   */
  async analyzePages(opts: {
    readonly pages: ReadonlyArray<{
      readonly url: string;
      readonly title: string;
      readonly pageType?: string;
      readonly screenshotBase64: string;
    }>;
  }): Promise<AnalyzePagesResult> {
    const analyst = new VisualAnalyst(this.anthropic);
    const observations: VisualAnalystObservation[] = [];

    for (let i = 0; i < opts.pages.length; i++) {
      const page = opts.pages[i]!;
      const tiles = await compressForAnalysisToTiles(
        Buffer.from(page.screenshotBase64, "base64"),
      );

      const observation = await analyst.analyze(
        {
          url: page.url,
          title: page.title,
          pageType: page.pageType ?? "landing",
          seq: i + 1,
        },
        tiles,
      );

      observations.push(observation);
    }

    return { observations };
  }

  /**
   * Generate a variation image from a screenshot + hypothesis.
   *
   * Uses Gemini's image generation model to produce an A/B test variation.
   */
  async generateVariation(opts: {
    readonly screenshotBase64: string;
    readonly hypothesis: string;
    readonly businessContext?: string;
  }): Promise<GenerateVariationResult> {
    const result = await generateVariationImage(
      this.gemini,
      DEFAULT_VARIATION_MODEL,
      opts.screenshotBase64,
      "image/jpeg",
      opts.hypothesis,
      opts.businessContext,
    );

    return {
      imageBase64: result.imageBase64,
      hypothesis: result.hypothesis,
    };
  }

  /**
   * Synthesize test ideas from observations.
   *
   * Takes pre-computed observations (from analyzeScreenshot/analyzePages)
   * and generates prioritized A/B test recommendations.
   */
  async synthesizeTests(opts: {
    readonly observations: readonly VisualAnalystObservation[];
    readonly businessContext: string;
  }): Promise<SynthesizeTestsResult> {
    const synthesizer = new TestSynthesizer(this.anthropic);
    const analysis = await synthesizer.synthesize(
      opts.observations,
      opts.businessContext,
    );

    return { analysis };
  }
}
