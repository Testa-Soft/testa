/**
 * Visual Analyst Agent — per-page CRO analysis using Gemini Flash vision.
 *
 * Each page screenshot is analyzed individually with running funnel context
 * (summaries of previously analyzed pages), producing structured observations.
 *
 * Designed to be called during crawl (via onPageCaptured) so analysis happens
 * in parallel with page capture.
 */

import { Type } from "@google/genai";
import type { GoogleGenAI } from "@google/genai";
import type { PageObservation } from "../shared/batch-analysis.js";
import { withRetry } from "../shared/gemini.js";
import { withLlmCall } from "../../observability/llm-instrument.js";
import { MODELS } from "../../config.js";

const DEFAULT_MODEL = MODELS.geminiFlash;

/** Minimal page info needed by the visual analyst. */
export interface VisualAnalystPageInput {
  readonly url: string;
  readonly title: string;
  readonly pageType: string;
  readonly seq: number;
}

/** Extended observation with a one-sentence summary used as memory context. */
export interface VisualAnalystObservation extends PageObservation {
  readonly summary: string;
}

/** Gemini response schema for structured per-page observation. */
const observationResponseSchema = {
  type: Type.OBJECT,
  properties: {
    pageUrl: { type: Type.STRING },
    pageTitle: { type: Type.STRING },
    issues: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: "Specific CRO issues found on this page",
    },
    opportunities: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: "Specific improvement opportunities",
    },
    heuristicNotes: {
      type: Type.OBJECT,
      properties: {
        usability: { type: Type.STRING },
        clarity: { type: Type.STRING },
        friction: { type: Type.STRING },
        trust: { type: Type.STRING },
        style: { type: Type.STRING },
      },
      required: ["usability", "clarity", "friction", "trust", "style"],
    },
    summary: {
      type: Type.STRING,
      description: "One-sentence summary of this page for funnel context",
    },
  },
  required: [
    "pageUrl",
    "pageTitle",
    "issues",
    "opportunities",
    "heuristicNotes",
    "summary",
  ],
} as const;

const SYSTEM_INSTRUCTION = `You are a senior Conversion Rate Optimization analyst performing a page-by-page funnel audit.

For each page screenshot you receive, analyze it for:
- Usability problems (navigation confusion, broken flows, hidden CTAs)
- Clarity issues (unclear value proposition, ambiguous messaging)
- Friction points (too many form fields, unclear progress, missing info)
- Trust gaps (missing social proof, no security badges, unclear policies)
- Style problems (visual hierarchy issues, inconsistent design, poor readability)
- Improvement opportunities visible in the screenshot

Be specific: reference exact elements, sections, and visible content.
If the screenshot is partially broken, note this and work with what's visible.

You will receive context about previously analyzed pages in the funnel — use this to identify cross-page patterns and funnel flow issues.`;

/**
 * Stateful per-page visual analyst. Maintains memory of previously analyzed
 * pages so each new analysis has funnel context.
 */
export class VisualAnalyst {
  private readonly gemini: GoogleGenAI;
  private readonly model: string;
  private readonly analyzedPages: VisualAnalystObservation[] = [];

  constructor(gemini: GoogleGenAI, model = DEFAULT_MODEL) {
    this.gemini = gemini;
    this.model = model;
  }

  /**
   * Analyze a single page screenshot with funnel context from prior pages.
   *
   * @param page - Page metadata (url, title, pageType, seq)
   * @param tiles - One or more JPEG buffers; multi-tile pages must come
   *   from `compressForAnalysisToTiles` and are top-to-bottom slices of a
   *   single tall page. The model is told this in the prompt header.
   */
  async analyze(
    page: VisualAnalystPageInput,
    tiles: readonly Buffer[],
  ): Promise<VisualAnalystObservation> {
    if (tiles.length === 0) {
      throw new Error("visual-analyst: tiles array must not be empty");
    }

    const memoryContext = this.buildMemoryContext();
    const prompt = this.buildPrompt(page, memoryContext, tiles.length);

    // Build the parts array: tiles in order, then the prompt text. The
    // prompt's "TILES" header tells the model the images are slices of
    // one page when there are multiple.
    const imageParts = tiles.map((buf) => ({
      inlineData: {
        mimeType: "image/jpeg" as const,
        data: buf.toString("base64"),
      },
    }));

    console.log(
      `[CRO:visual-analyst] Analyzing page ${page.seq}: "${page.title}" (${page.url}), ` +
        `tiles=${tiles.length}, prior context: ${this.analyzedPages.length} pages`,
    );
    const start = Date.now();

    const response = await withRetry(
      () =>
        withLlmCall(
          { provider: "gemini", model: this.model, op: "visual_analyst.analyze" },
          () => this.gemini.models.generateContent({
            model: this.model,
            contents: [
              {
                parts: [
                  ...imageParts,
                  { text: prompt },
                ],
              },
            ],
            config: {
              systemInstruction: SYSTEM_INSTRUCTION,
              responseMimeType: "application/json",
              responseSchema: observationResponseSchema,
            },
          }),
        ),
      3,
      2000,
    );

    const text = response.text;
    if (!text) {
      throw new Error(
        `Gemini returned empty response for page ${page.seq}: ${page.url}`,
      );
    }

    const parsed = JSON.parse(text) as VisualAnalystObservation;

    // Ensure url/title match the input (Gemini may echo incorrectly)
    const observation: VisualAnalystObservation = {
      ...parsed,
      pageUrl: page.url,
      pageTitle: page.title,
    };

    this.analyzedPages.push(observation);

    console.log(
      `[CRO:visual-analyst] Page ${page.seq} done in ${Date.now() - start}ms — ` +
        `issues=${observation.issues.length}, opportunities=${observation.opportunities.length}`,
    );

    return observation;
  }

  /** Get all observations collected so far. */
  getObservations(): readonly VisualAnalystObservation[] {
    return this.analyzedPages;
  }

  private buildMemoryContext(): string {
    if (this.analyzedPages.length === 0) {
      return "This is the FIRST page in the funnel. No prior context.";
    }

    const lines = this.analyzedPages.map(
      (obs, i) =>
        `  Page ${i + 1}: "${obs.pageTitle}" (${obs.pageUrl}) — ${obs.summary}`,
    );

    return `FUNNEL CONTEXT (${this.analyzedPages.length} pages analyzed so far):\n${lines.join("\n")}`;
  }

  private buildPrompt(
    page: VisualAnalystPageInput,
    memoryContext: string,
    tileCount: number,
  ): string {
    const tileHeader =
      tileCount > 1
        ? `TILES: This page is too tall to fit in a single image. The ${tileCount} images above are top-to-bottom slices of one continuous page (each consecutive tile shares ~200 px of overlap with the previous one). Treat them as ONE page, not ${tileCount} separate pages.\n\n`
        : "";

    return `${tileHeader}Analyze this page screenshot for CRO issues and opportunities.

PAGE INFO:
- URL: ${page.url}
- Title: "${page.title}"
- Page type: ${page.pageType}
- Position in funnel: page ${page.seq}

${memoryContext}

Analyze the screenshot and respond with structured JSON. Be specific about what you see — reference exact UI elements, text, and layout issues. Include a one-sentence summary of this page for use as context when analyzing the next page.`;
  }
}
