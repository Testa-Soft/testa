import { createHash } from "node:crypto";
import { z } from "zod";
import type { ClaudeClient } from "../../../ai/claude-client.js";
import type { PageSnapshot } from "../types.js";
import type { PlannedAction } from "./action-recipes.js";
import type { CrawlerLogger } from "../types.js";
import { getTestEmail } from "./field-matcher.js";

// ─── In-memory LLM analysis cache ───

interface CachedResponse {
  readonly actions: readonly PlannedAction[];
  readonly isTerminal: boolean;
  readonly pageType: string;
  readonly reasoning: string;
}

const analysisCache = new Map<string, CachedResponse>();

function buildCacheKey(snapshot: PageSnapshot): string {
  const parts = [
    snapshot.headings.slice(0, 8).join("|"),
    snapshot.bodyText.slice(0, 200),
    snapshot.elements
      .slice(0, 20)
      .map((e) => `${e.tag}:${e.text.slice(0, 30)}`)
      .join("|"),
  ];
  return createHash("sha256").update(parts.join("|||")).digest("hex");
}

const LlmActionSchema = z.object({
  type: z.enum(["click", "fill"]),
  selector: z.string(),
  label: z.string().optional().default(""),
  value: z.string().optional(),
  fillType: z
    .enum(["text", "email", "select", "checkbox", "radio", "click"])
    .optional(),
});

const LlmFallbackResponseSchema = z.object({
  actions: z.array(LlmActionSchema),
  pageType: z.string(),
  isTerminal: z.boolean(),
  reasoning: z.string(),
});

export type LlmFallbackResponse = z.infer<typeof LlmFallbackResponseSchema>;

function buildFallbackSystem(): string {
  return `You are a web crawler assistant. Your job is to analyze a page snapshot and decide what to click or fill to navigate toward a payment form or signup page.

You receive a structured snapshot of the current page (headings, elements, forms, links). You must return a JSON object with:
- actions: array of click/fill actions to take on this page
- pageType: what kind of page this is (quiz, form, landing, pricing, checkout, other)
- isTerminal: true if this is a payment/checkout page (no further navigation needed)
- reasoning: brief explanation

Rules:
- Prefer buttons/CTAs that lead toward checkout, signup, or purchase
- For quiz pages, select an appropriate option to advance the quiz (pick whichever seems most typical/common if no option stands out), then click Continue/Next if present
- For forms, fill fields using this test data:
  email: ${getTestEmail()}
  name: Jane Smith
  firstName: Jane, lastName: Smith
  phone: +15550123456
  age: 28
  height: 5ft 8in / 172cm
  weight: 180lbs / 82kg
  targetWeight: 150lbs / 68kg
- For landing pages, click the primary CTA
- If the page is a checkout/payment form, mark isTerminal=true and return empty actions
- Return at most 5 actions
- Use the exact selectors from the snapshot
- IMPORTANT: If there is a text input field, you MUST fill it before clicking Continue/Submit`;
}

/**
 * Single-shot stateless LLM call for when heuristics can't classify
 * or navigate a page. Sends ONLY the current snapshot (never grows).
 *
 * Results are cached by content hash to avoid duplicate LLM calls on
 * pages with identical content (common after SPA no-ops). Cache is
 * skipped when `actionContext` is present (re-consultation needs
 * fresh analysis).
 *
 * Returns planned actions or empty array if the page is terminal.
 */
export async function askLlm(
  claude: ClaudeClient,
  snapshot: PageSnapshot,
  url: string,
  failedActions: readonly string[],
  visitedUrls: readonly string[],
  logger: CrawlerLogger,
  actionContext?: string,
): Promise<{ actions: readonly PlannedAction[]; isTerminal: boolean; pageType: string; reasoning: string }> {
  // Check cache (skip when re-consulting with context)
  if (!actionContext) {
    const cacheKey = buildCacheKey(snapshot);
    const cached = analysisCache.get(cacheKey);
    if (cached) {
      logger.info(`LLM cache hit — reusing previous analysis`);
      return cached;
    }
  }

  // Build a compact representation of the snapshot
  const compactSnapshot = {
    url,
    title: snapshot.title,
    headings: snapshot.headings.slice(0, 8),
    bodyText: snapshot.bodyText.slice(0, 400),
    elements: snapshot.elements.slice(0, 20).map((e) => ({
      tag: e.tag,
      text: e.text.slice(0, 60),
      selector: e.selector,
      type: e.type,
      href: e.href,
      aboveFold: e.aboveFold,
    })),
    forms: snapshot.forms.slice(0, 3).map((f) => ({
      fields: f.fields.slice(0, 8).map((field) => ({
        tag: field.tag,
        type: field.type,
        name: field.name,
        placeholder: field.placeholder,
        selector: field.selector,
      })),
      submitSelector: f.submitSelector,
    })),
  };

  const contextPreamble = actionContext
    ? `IMPORTANT CONTEXT: ${actionContext}\n\n`
    : "";

  const prompt = `${contextPreamble}Analyze this page and tell me what to click/fill to reach checkout or signup.

URL: ${url}
${failedActions.length > 0 ? `\nPrevious failed actions (avoid these): ${failedActions.join(", ")}` : ""}
${visitedUrls.length > 0 ? `\nAlready visited (avoid navigating back): ${visitedUrls.slice(-10).join(", ")}` : ""}

Page snapshot:
${JSON.stringify(compactSnapshot, null, 2)}`;

  try {
    const response = await claude.completeStructured(
      prompt,
      LlmFallbackResponseSchema,
      {
        system: buildFallbackSystem(),
        maxTokens: 1024,
        maxRounds: 1,
      },
    );

    logger.info(
      `LLM fallback: ${response.pageType} (terminal=${response.isTerminal}), ${response.actions.length} actions — ${response.reasoning}`,
    );

    const result = {
      actions: response.actions,
      isTerminal: response.isTerminal,
      pageType: response.pageType,
      reasoning: response.reasoning,
    };

    // Cache the result (only for non-contextual calls)
    if (!actionContext) {
      const cacheKey = buildCacheKey(snapshot);
      analysisCache.set(cacheKey, result);
    }

    return result;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.warning(`LLM fallback failed: ${msg}`);
    return {
      actions: [],
      isTerminal: false,
      pageType: "unknown",
      reasoning: `LLM fallback error: ${msg}`,
    };
  }
}
