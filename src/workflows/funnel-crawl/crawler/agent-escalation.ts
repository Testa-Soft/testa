import type { Page } from "playwright";
import type { ClaudeClient } from "../../../ai/claude-client.js";
import type { CrawlerLogger } from "../types.js";
import type { CrawlSession } from "./crawl-session.js";
import type { ScreenshotStore } from "../storage/screenshot-store.js";
import { createBrowserTools, type BrowserToolContext } from "../tools/index.js";
import { buildCrawlerSystemPrompt } from "../agent-prompt.js";

const AGENT_MAX_ROUNDS = 15;

export interface AgentEscalationOptions {
  readonly claude: ClaudeClient;
  readonly page: Page;
  readonly store: ScreenshotStore;
  readonly session: CrawlSession;
  readonly logger: CrawlerLogger;
  readonly config: {
    readonly waitAfterClick: number;
    readonly viewportWidth: number;
    readonly viewportHeight: number;
  };
  readonly url: string;
  readonly failedActions: readonly string[];
}

/**
 * Tier 3 escalation: hands the page to a full Claude agent loop with
 * browser tools. The agent can take screenshots, click elements, fill
 * forms, and navigate — whatever it takes to make progress.
 *
 * Progress is measured by URL change or session page count increase.
 * Returns `{ madeProgress: true }` if either happened.
 */
export async function escalateToAgent(
  options: AgentEscalationOptions,
): Promise<{ madeProgress: boolean }> {
  const { claude, page, store, session, logger, config, url, failedActions } = options;

  const urlBefore = page.url();
  const pageCountBefore = session.getPages().length;

  try {
    const toolCtx: BrowserToolContext = { page, store, session, logger, config };
    const tools = createBrowserTools(toolCtx);

    const visitedUrls = session.getVisitedUrls().slice(-10);

    const prompt = buildAgentPrompt(url, failedActions, visitedUrls);

    await claude.complete(prompt, {
      system: buildCrawlerSystemPrompt(),
      tools,
      maxRounds: AGENT_MAX_ROUNDS,
      maxTokens: 4096,
    });
  } catch (err) {
    // "Max tool-calling rounds exceeded" is expected — the agent may
    // have made progress before running out of rounds. Log the error
    // but fall through to the progress check below.
    const msg = err instanceof Error ? err.message : String(err);
    logger.warning(`Agent escalation error: ${msg}`);
  }

  const urlAfter = page.url();
  const pageCountAfter = session.getPages().length;
  const madeProgress = urlAfter !== urlBefore || pageCountAfter > pageCountBefore;

  logger.info(
    `Agent escalation result: madeProgress=${madeProgress} (url: ${urlBefore} → ${urlAfter}, pages: ${pageCountBefore} → ${pageCountAfter})`,
  );

  return { madeProgress };
}

function buildAgentPrompt(
  url: string,
  failedActions: readonly string[],
  visitedUrls: readonly string[],
): string {
  const parts: string[] = [
    `You are on this page: ${url}`,
    "",
    "The heuristic crawler and single-shot LLM both failed to make progress on this page. You need to figure out what to do.",
    "",
    "IMPORTANT: When filling text inputs, the submit/continue button may be disabled until React processes the input. After filling, wait a moment, then try clicking the submit/continue button. If it's still disabled, try clearing the field and typing the value again character by character.",
    "",
    "Use your browser tools to navigate toward checkout/signup from this page. Take a screenshot before finishing to capture the final state. Call report_findings when you're done exploring this path.",
  ];

  if (failedActions.length > 0) {
    parts.push("");
    parts.push(`Actions that already failed (do NOT repeat these): ${failedActions.join(", ")}`);
  }

  if (visitedUrls.length > 0) {
    parts.push("");
    parts.push(`Recently visited URLs (avoid backtracking): ${visitedUrls.join(", ")}`);
  }

  return parts.join("\n");
}
