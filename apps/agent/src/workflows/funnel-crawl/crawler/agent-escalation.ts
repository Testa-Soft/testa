import type { Page } from 'playwright';
import type { ClaudeClient, RoundCompleteEvent } from '../../../ai/claude-client.js';
import { getPrompt, hasOverride } from '../../../cro/console/prompt-registry.js';
import { buildCrawlerSystemPrompt, buildCrawlerSystemPromptForMode } from '../agent-prompt.js';
import type { Mode } from '../mode/types.js';
import type { ScreenshotStore } from '../storage/screenshot-store.js';
import { type BrowserToolContext, createBrowserTools } from '../tools/index.js';
import type { CrawlerLogger } from '../types.js';
import type { CrawlSession } from './crawl-session.js';

const AGENT_MAX_ROUNDS = 3;

/**
 * Hard timeout for a single agent escalation call (ms). Bumped 15→25s
 * after perfectbody.me/v2 hit the timeout on its very first escalation —
 * the agent had time to try one selector and one fallback, neither
 * worked, and the timeout killed it before it could try a third
 * approach. 25s gives room for ~3 tool-call rounds (snapshot + click +
 * verify) instead of just 1-2.
 */
const AGENT_TIMEOUT_MS = 25_000;

export interface Tier2Attempt {
  readonly actionSummary: string;
  readonly reasoning: string;
}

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
  readonly onRound?: (event: RoundCompleteEvent) => void;
  readonly tier2Attempts?: readonly Tier2Attempt[];
  /**
   * Detected/forced site mode. When set, picks the per-mode Tier-3
   * prompt (focused on the buy walk for ecommerce, breadth scan for
   * landing, funnel walk for funnel). When undefined, falls back to
   * the legacy mega-prompt.
   */
  readonly mode?: Mode;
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
  const { claude, page, store, session, logger, config, url, failedActions, tier2Attempts, mode } =
    options;

  const urlBefore = page.url();
  const pageCountBefore = session.getPages().length;

  let timeoutId: ReturnType<typeof setTimeout> | null = null;
  try {
    const toolCtx: BrowserToolContext = { page, store, session, logger, config };
    const tools = createBrowserTools(toolCtx);

    const visitedUrls = session.getVisitedUrls().slice(-10);

    const prompt = buildAgentPrompt(url, failedActions, visitedUrls, tier2Attempts);

    await Promise.race([
      claude.complete(prompt, {
        // Resolution order:
        //   1. Console registry override (operator-tuned `crawler.system`)
        //   2. Per-mode prompt when a mode is known (Phase 3F)
        //   3. Legacy consolidated prompt
        system: hasOverride('crawler.system')
          ? getPrompt('crawler.system')
          : mode !== undefined
            ? buildCrawlerSystemPromptForMode(mode)
            : buildCrawlerSystemPrompt(),
        tools,
        maxRounds: AGENT_MAX_ROUNDS,
        maxTokens: 4096,
        onRound: options.onRound,
      }),
      new Promise<never>((_resolve, reject) => {
        timeoutId = setTimeout(() => reject(new Error('Agent timeout')), AGENT_TIMEOUT_MS);
      }),
    ]);
  } catch (err) {
    // "Max tool-calling rounds exceeded" is expected — the agent may
    // have made progress before running out of rounds. Log the error
    // but fall through to the progress check below.
    const msg = err instanceof Error ? err.message : String(err);
    logger.warning(`Agent escalation error: ${msg}`);
  } finally {
    if (timeoutId !== null) clearTimeout(timeoutId);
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
  tier2Attempts?: readonly Tier2Attempt[],
): string {
  const parts: string[] = [
    `You are on this page: ${url}`,
    '',
    'The heuristic crawler and single-shot LLM both failed to make progress on this page. You need to figure out what to do.',
    '',
    "IMPORTANT: When filling text inputs, the submit/continue button may be disabled until React processes the input. After filling, wait a moment, then try clicking the submit/continue button. If it's still disabled, try clearing the field and typing the value again character by character.",
    '',
    "Use your browser tools to navigate toward checkout/signup from this page. Take a screenshot before finishing to capture the final state. Call report_findings when you're done exploring this path.",
  ];

  if (failedActions.length > 0) {
    parts.push('');
    parts.push(`Actions that already failed (do NOT repeat these): ${failedActions.join(', ')}`);
  }

  if (visitedUrls.length > 0) {
    parts.push('');
    parts.push(`Recently visited URLs (avoid backtracking): ${visitedUrls.join(', ')}`);
  }

  if (tier2Attempts && tier2Attempts.length > 0) {
    parts.push('');
    parts.push(`The LLM tried ${tier2Attempts.length} different approaches, all failed:`);
    for (const [i, attempt] of tier2Attempts.entries()) {
      parts.push(`  Attempt ${i + 1}: [${attempt.actionSummary}] — ${attempt.reasoning}`);
    }
    parts.push(
      "Try a completely different approach. Consider scrolling, using different selectors, or interacting with elements the LLM couldn't reach.",
    );
  }

  return parts.join('\n');
}
