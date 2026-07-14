import type { Page } from "playwright";
import type { ClaudeClient, RoundCompleteEvent } from "../../../ai/claude-client.js";
import type { CrawlerLogger } from "../types.js";
import type { CrawlSession } from "./crawl-session.js";
import type { ScreenshotStore } from "../storage/screenshot-store.js";
import { createBrowserTools, type BrowserToolContext } from "../tools/index.js";
import { buildCrawlerSystemPrompt } from "../agent-prompt.js";
import { getPrompt, hasOverride } from "../../../cro/console/prompt-registry.js";

const AGENT_MAX_ROUNDS = 3;

/** Hard timeout for a single agent escalation call (ms). */
const AGENT_TIMEOUT_MS = 15_000;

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
   * Override the agent system prompt (used by specialized subagents — see
   * `subagents/`). When omitted, the canonical crawler prompt (or its console
   * override) is used, preserving generic Tier-3 behavior exactly.
   */
  readonly systemPrompt?: string;
  /** Override the per-call task prompt. When omitted, the generic Tier-3 prompt is built. */
  readonly taskPrompt?: string;
  /** Override the agent-loop round budget. Defaults to AGENT_MAX_ROUNDS. */
  readonly maxRounds?: number;
  /** Override the hard per-call timeout (ms). Defaults to AGENT_TIMEOUT_MS. */
  readonly timeoutMs?: number;
  /** Label for log lines (e.g. a subagent id). Defaults to "agent". */
  readonly label?: string;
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
  const { claude, page, store, session, logger, config, url, failedActions, tier2Attempts } = options;
  const label = options.label ?? "Agent";
  const maxRounds = options.maxRounds ?? AGENT_MAX_ROUNDS;
  const timeoutMs = options.timeoutMs ?? AGENT_TIMEOUT_MS;

  const urlBefore = page.url();
  const pageCountBefore = session.getPages().length;

  let timeoutId: ReturnType<typeof setTimeout> | null = null;
  try {
    const toolCtx: BrowserToolContext = { page, store, session, logger, config };
    const tools = createBrowserTools(toolCtx);

    const visitedUrls = session.getVisitedUrls().slice(-10);

    const prompt =
      options.taskPrompt ??
      buildAgentPrompt(url, failedActions, visitedUrls, tier2Attempts);

    // A subagent supplies its own specialized system prompt; otherwise use the
    // console override (when colleagues have tuned crawler.system) or the
    // canonical builder — generic Tier-3 behavior is unchanged.
    const system =
      options.systemPrompt ??
      (hasOverride("crawler.system")
        ? getPrompt("crawler.system")
        : buildCrawlerSystemPrompt());

    await Promise.race([
      claude.complete(prompt, {
        system,
        tools,
        maxRounds,
        maxTokens: 4096,
        onRound: options.onRound,
      }),
      new Promise<never>((_resolve, reject) => {
        timeoutId = setTimeout(() => reject(new Error(`${label} timeout`)), timeoutMs);
      }),
    ]);
  } catch (err) {
    // "Max tool-calling rounds exceeded" is expected — the agent may
    // have made progress before running out of rounds. Log the error
    // but fall through to the progress check below.
    const msg = err instanceof Error ? err.message : String(err);
    logger.warning(`${label} escalation error: ${msg}`);
  } finally {
    if (timeoutId !== null) clearTimeout(timeoutId);
  }

  const urlAfter = page.url();
  const pageCountAfter = session.getPages().length;
  const madeProgress = urlAfter !== urlBefore || pageCountAfter > pageCountBefore;

  logger.info(
    `${label} escalation result: madeProgress=${madeProgress} (url: ${urlBefore} → ${urlAfter}, pages: ${pageCountBefore} → ${pageCountAfter})`,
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

  if (tier2Attempts && tier2Attempts.length > 0) {
    parts.push("");
    parts.push(`The LLM tried ${tier2Attempts.length} different approaches, all failed:`);
    for (const [i, attempt] of tier2Attempts.entries()) {
      parts.push(`  Attempt ${i + 1}: [${attempt.actionSummary}] — ${attempt.reasoning}`);
    }
    parts.push("Try a completely different approach. Consider scrolling, using different selectors, or interacting with elements the LLM couldn't reach.");
  }

  return parts.join("\n");
}
