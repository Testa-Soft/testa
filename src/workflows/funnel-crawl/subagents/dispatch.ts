import type { Page } from "playwright";
import type { ClaudeClient, RoundCompleteEvent } from "../../../ai/claude-client.js";
import type { CrawlerLogger, PageSnapshot } from "../types.js";
import type { CrawlSession } from "../crawler/crawl-session.js";
import type { ScreenshotStore } from "../storage/screenshot-store.js";
import { escalateToAgent } from "../crawler/agent-escalation.js";
import { extractEcommerceProbe } from "./ecommerce-probe.js";
import { selectSubagent } from "./registry.js";
import type { SubagentTaskContext } from "./types.js";

/**
 * Minimum detector confidence to dispatch proactively (the core saw a strong
 * commerce-action signal — a real product/cart/checkout page — and hands off
 * BEFORE the generic tiers can mis-fire on it, e.g. submit a newsletter form).
 * Deliberately high so platform-only / URL-only signals don't pull a
 * quiz/landing funnel into the buy-walk.
 */
export const PROACTIVE_THRESHOLD = 0.8;

/**
 * Minimum detector confidence to dispatch as a stuck-escalation fallback (the
 * generic tiers already failed on this page, so a weaker commerce signal —
 * e.g. a bare /products URL — is enough to justify trying the specialist).
 */
export const STUCK_THRESHOLD = 0.45;

export type DispatchMode = "proactive" | "stuck";

export interface DispatchResult {
  readonly dispatched: boolean;
  readonly madeProgress: boolean;
  readonly subagentId?: string;
  readonly signals?: readonly string[];
}

export interface MaybeDispatchOptions {
  readonly claude: ClaudeClient;
  readonly page: Page;
  readonly snapshot: PageSnapshot;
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
  readonly mode: DispatchMode;
  readonly iteration: number;
  readonly onRound?: (event: RoundCompleteEvent) => void;
}

/**
 * Probe the page for commerce-action signals, pick the most specific matching
 * subagent, and — if its confidence clears the mode threshold — run it as an
 * agent loop with the subagent's specialized prompts.
 *
 * Returns `{ dispatched: false }` (no LLM cost) when no subagent matches or the
 * confidence is below threshold — this is the common case for quiz/landing/SaaS
 * pages, which is exactly why the generic crawl path is never regressed.
 *
 * Never throws — the probe degrades to "no signal" and `escalateToAgent` is
 * itself fully wrapped.
 */
export async function maybeDispatchSubagent(
  opts: MaybeDispatchOptions,
): Promise<DispatchResult> {
  const { claude, page, snapshot, store, session, logger, config, url, failedActions, mode, iteration } = opts;

  const probe = await extractEcommerceProbe(page, logger);
  const selection = selectSubagent(probe, snapshot, url);
  if (!selection) return { dispatched: false, madeProgress: false };

  const threshold = mode === "proactive" ? PROACTIVE_THRESHOLD : STUCK_THRESHOLD;
  const { subagent, match } = selection;
  if (match.confidence < threshold) {
    logger.info(
      `[iter ${iteration}] Subagent ${subagent.id} matched (conf ${(match.confidence * 100).toFixed(0)}%) but below ${mode} threshold ${threshold * 100}% — not dispatching`,
    );
    return { dispatched: false, madeProgress: false };
  }

  logger.info(
    `[iter ${iteration}] Dispatching ${subagent.id} subagent [${mode}] (conf ${(match.confidence * 100).toFixed(0)}%): ${match.signals.join(", ")}`,
  );

  const taskCtx: SubagentTaskContext = {
    url,
    failedActions,
    visitedUrls: session.getVisitedUrls().slice(-10),
    signals: match.signals,
  };

  const result = await escalateToAgent({
    claude,
    page,
    store,
    session,
    logger,
    config,
    url,
    failedActions,
    onRound: opts.onRound,
    systemPrompt: subagent.buildSystemPrompt(),
    taskPrompt: subagent.buildTaskPrompt(taskCtx),
    maxRounds: subagent.maxRounds,
    timeoutMs: subagent.timeoutMs,
    label: `subagent:${subagent.id}`,
  });

  return {
    dispatched: true,
    madeProgress: result.madeProgress,
    subagentId: subagent.id,
    signals: match.signals,
  };
}
