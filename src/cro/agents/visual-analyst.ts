/**
 * Visual Analyst Agent — per-page CRO analysis using Claude Haiku 4.5.
 *
 * Each page screenshot is analyzed individually with running funnel context
 * (summaries of previously analyzed pages), producing structured observations.
 * Designed to be called during crawl (via onPageCaptured) so analysis
 * happens in parallel with page capture.
 *
 * Migrated from Gemini Flash → Claude Haiku to consolidate on a single
 * provider. Schema/hint pattern matches every other CRO Claude call so
 * generateWithClaude's repair pipeline applies uniformly.
 */
import type Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import type { PageObservation } from "../shared/batch-analysis.js";
import { generateWithClaude } from "../shared/claude-cro.js";
import { MODELS } from "../../config.js";
import { getPrompt } from "../console/prompt-registry.js";

const DEFAULT_MODEL = MODELS.claudeHaiku;
const PROMPT_NAME = "observation.system";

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

const heuristicNotesSchema = z.object({
  usability: z.string(),
  clarity: z.string(),
  friction: z.string(),
  trust: z.string(),
  style: z.string(),
});

const observationSchema = z.object({
  pageUrl: z.string(),
  pageTitle: z.string(),
  issues: z.array(z.string()),
  opportunities: z.array(z.string()),
  heuristicNotes: heuristicNotesSchema,
  summary: z.string(),
});

const OBSERVATION_SCHEMA_HINT = `{
  "pageUrl": "string",
  "pageTitle": "string",
  "issues": ["string — specific CRO issue found on this page"],
  "opportunities": ["string — specific improvement opportunity"],
  "heuristicNotes": {
    "usability": "string",
    "clarity": "string",
    "friction": "string",
    "trust": "string",
    "style": "string"
  },
  "summary": "string — one sentence describing this page for funnel context"
}`;

/**
 * Stateful per-page visual analyst. Maintains memory of previously analyzed
 * pages so each new analysis has funnel context.
 */
export class VisualAnalyst {
  private readonly anthropic: Anthropic;
  private readonly model: string;
  private readonly analyzedPages: VisualAnalystObservation[] = [];

  constructor(anthropic: Anthropic, model = DEFAULT_MODEL) {
    this.anthropic = anthropic;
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

    const result = await generateWithClaude(this.anthropic, {
      model: this.model,
      system: getPrompt(PROMPT_NAME),
      prompt,
      imageParts,
      maxTokens: 2048,
      schema: observationSchema,
      schemaHint: OBSERVATION_SCHEMA_HINT,
      observability: {
        promptName: PROMPT_NAME,
        taskName: "visual-analysis",
      },
    });

    // Defensive: pin url/title to the canonical input regardless of what
    // the model echoes — the orchestrator relies on these matching the
    // crawled page record so the manifest stays consistent.
    const observation: VisualAnalystObservation = {
      ...result,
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

    // For interactive page types, inject a specific reminder about intentional
    // disabled states. The screenshot is captured before any user input, so
    // primary CTAs will appear greyed/inactive by design on these page types.
    const interactionNote = this.buildInteractionNote(page.pageType);

    return `${tileHeader}Analyze this page screenshot for CRO issues and opportunities.

PAGE INFO:
- URL: ${page.url}
- Title: "${page.title}"
- Page type: ${page.pageType}
- Position in funnel: page ${page.seq}
${interactionNote}
${memoryContext}

Analyze the screenshot and respond with structured JSON. Be specific about what you see — reference exact UI elements, text, and layout issues. Include a one-sentence summary of this page for use as context when analyzing the next page.`;
  }

  /**
   * Returns a page-type-specific interaction state note when the page type
   * commonly has intentional disabled/greyed CTAs in the initial screenshot.
   * Empty string for page types where this isn't a concern.
   */
  private buildInteractionNote(pageType: string): string {
    switch (pageType) {
      case "quiz":
        return "\nINTERACTION NOTE: This is a quiz page. The screenshot is captured before the user has made a selection. Primary CTAs (\"Next\", \"Continue\") are intentionally greyed/disabled in this pre-selection state — this is correct UX, not a conversion barrier. Only flag the CTA if it appears to be permanently inaccessible regardless of selection state.\n";
      case "form":
        return "\nINTERACTION NOTE: This is a form page. Submit / primary action buttons are intentionally inactive until required fields are filled. A greyed submit button in an empty form state is expected design — not a defect.\n";
      case "checkout":
        return "\nINTERACTION NOTE: This is a checkout page. \"Pay now\" / \"Complete order\" buttons may appear disabled until billing fields are completed — this is intentional. Do not flag as a low-contrast or accessibility issue.\n";
      default:
        return "";
    }
  }
}
