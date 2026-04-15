import type { Page } from "playwright";
import type { ClaudeClient } from "../../../ai/claude-client.js";
import type { CrawlerLogger, PageSnapshot } from "../types.js";
import type { CrawlSession } from "./crawl-session.js";
import type { ScreenshotStore } from "../storage/screenshot-store.js";
import {
  extractPageSnapshot,
  snapshotDiff,
  dismissPopups,
  waitForSettle,
} from "../browser/page-utils.js";
import {
  executeAdvanceAction,
  executeFillAction,
  preparePageForCrawling,
} from "./actions.js";
import { detectOverlay } from "./detect-overlay.js";
import { classifyPage } from "./page-classifier.js";
import { getRecipe, scoreLink, type PlannedAction } from "./action-recipes.js";
import { capturePage } from "./capture-page.js";
import { askLlm } from "./llm-fallback.js";
import { escalateToAgent } from "./agent-escalation.js";
import type { LlmAction } from "../schemas.js";

/** Max consecutive stuck iterations before popping branch or ending. */
const MAX_CONSECUTIVE_STUCK = 3;

/** Max agent loop escalations per crawl (each costs ~$0.05-0.20). */
const MAX_AGENT_ESCALATIONS = 5;

/** Max iterations without capturing a new page before bailing. */
const MAX_ITERATIONS_WITHOUT_CAPTURE = 10;

/** Max times the same URL can be visited before we consider it a loop. */
const MAX_URL_VISITS = 3;

export interface HeuristicCrawlOptions {
  readonly page: Page;
  readonly store: ScreenshotStore;
  readonly session: CrawlSession;
  readonly logger: CrawlerLogger;
  readonly config: {
    readonly waitAfterClick: number;
    readonly viewportWidth: number;
    readonly viewportHeight: number;
  };
  readonly claude?: ClaudeClient;
  readonly maxIterations?: number;
}

interface BranchEntry {
  readonly url: string;
  readonly selector: string;
  readonly label: string;
  readonly score: number;
}

/**
 * Main heuristic crawl loop with three-tier escalation:
 *   Tier 1: Local heuristic recipes (instant, $0)
 *   Tier 2: Single-shot LLM fallback (~1-2s, ~$0.002)
 *   Tier 3: Full Claude agent loop with browser tools (10-60s, ~$0.05-0.20)
 *
 * Tracks consecutive stuck iterations instead of global LLM budgets.
 * If 3 consecutive escalations all fail to produce progress, the crawl
 * pops a branch or terminates.
 */
export async function runHeuristicCrawl(
  startUrl: string,
  opts: HeuristicCrawlOptions,
): Promise<void> {
  const {
    page,
    store,
    session,
    logger,
    config,
    claude,
    maxIterations = 80,
  } = opts;

  let iteration = 0;
  let consecutiveStuck = 0;
  let llmCallCount = 0;
  let agentCallCount = 0;
  let lastCaptureIteration = 0;
  const failedActions: string[] = [];

  // Same-recipe-at-same-URL detection: if we generate the exact same
  // recipe at the exact same URL twice in a row, we're stuck — skip
  // action execution and force Tier 3 escalation.
  let lastRecipeFingerprint = "";
  let lastRecipeUrl = "";
  let sameRecipeRepeatCount = 0;

  // Branch exploration stack (depth-first)
  const branchStack: BranchEntry[] = [];
  // Persistent set: every selector ever pushed — prevents re-pushing popped branches
  const everStackedSelectors = new Set<string>();
  // URLs where we found terminal pages — skip immediately on revisit
  const terminalUrls = new Set<string>();
  // Per-URL visit counter — breaks cross-URL loops (e.g. checkout→payment→plan→checkout)
  const urlVisitCount = new Map<string, number>();

  // Navigate to start URL
  logger.info(`Navigating to ${startUrl}`);
  await page.goto(startUrl, { waitUntil: "domcontentloaded", timeout: 30_000 });
  await waitForSettle(page, config.waitAfterClick);
  await preparePageForCrawling(page);
  await dismissPopups(page);

  while (iteration < maxIterations) {
    iteration++;

    if (session.hasReachedPageCap()) {
      logger.info(`Page cap reached after ${iteration} iterations`);
      break;
    }

    // Bail-out: too many iterations without capturing a new page
    if (iteration - lastCaptureIteration > MAX_ITERATIONS_WITHOUT_CAPTURE) {
      logger.info(
        `No new page captured in ${MAX_ITERATIONS_WITHOUT_CAPTURE} iterations — popping branch or ending`,
      );
      if (!await popAndNavigateBranch(page, branchStack, config, logger, terminalUrls)) {
        logger.info("No more branches — ending crawl");
        break;
      }
      lastCaptureIteration = iteration;
      consecutiveStuck = 0;
      sameRecipeRepeatCount = 0;
      lastRecipeFingerprint = "";
      continue;
    }

    const url = page.url();
    logger.info(`[iter ${iteration}] URL: ${url}`);

    // ─── TERMINAL URL FAST-PATH ───
    // If we already found and captured a terminal at this URL, skip it.
    if (terminalUrls.has(url)) {
      logger.info(`[iter ${iteration}] Already captured terminal at this URL — popping branch`);
      if (!await popAndNavigateBranch(page, branchStack, config, logger, terminalUrls)) {
        break;
      }
      consecutiveStuck = 0;
      continue;
    }

    // ─── URL LOOP DETECTION ───
    // Break out if we keep revisiting the same URL (cross-URL loop).
    const visitCount = (urlVisitCount.get(url) ?? 0) + 1;
    urlVisitCount.set(url, visitCount);
    if (visitCount > MAX_URL_VISITS) {
      terminalUrls.add(url); // Prevent future visits via terminal fast-path + branch skip
      logger.info(`[iter ${iteration}] URL visited ${visitCount} times — marking saturated`);
      if (!await popAndNavigateBranch(page, branchStack, config, logger, terminalUrls)) {
        break;
      }
      consecutiveStuck = 0;
      continue;
    }

    // ─── SNAPSHOT ───
    const snapshot = await extractPageSnapshot(page);

    // ─── CAPTURE (always try to capture the current state) ───
    const classification = classifyPage(snapshot, url);
    logger.info(
      `[iter ${iteration}] Classified: ${classification.pageType} (${(classification.confidence * 100).toFixed(0)}%)${classification.subType ? ` / ${classification.subType}` : ""} — ${classification.signals.join(", ")}`,
    );

    // Also detect payment overlays (Stripe iframes, etc.) — these are terminal
    const paymentOverlay = await detectOverlay(page);
    const isTerminal =
      classification.pageType === "checkout" ||
      paymentOverlay?.type === "payment_iframe";

    const captureResult = await capturePage({
      page,
      store,
      session,
      logger,
      config,
      pageType: isTerminal ? "checkout" : classification.pageType,
      isTerminal,
      reasoning: isTerminal && paymentOverlay?.type === "payment_iframe"
        ? `Payment iframe detected: ${paymentOverlay.text}`
        : `Heuristic: ${classification.signals.join(", ")}`,
    });

    if (captureResult.capReached) {
      logger.info("Page cap reached during capture");
      break;
    }

    if (captureResult.captured) {
      lastCaptureIteration = iteration;
      logger.info(
        `[iter ${iteration}] Captured page ${captureResult.pageSeq}: ${captureResult.title}`,
      );
    }

    // ─── TERMINAL CHECK ───
    if (isTerminal) {
      terminalUrls.add(url);
      logger.info(
        `[iter ${iteration}] Terminal page found (${paymentOverlay?.type === "payment_iframe" ? "payment iframe" : "checkout"})`,
      );
      // Try next branch
      if (!await popAndNavigateBranch(page, branchStack, config, logger, terminalUrls)) {
        logger.info("No more branches to explore");
        break;
      }
      consecutiveStuck = 0;
      continue;
    }

    // ─── TIER 1: HEURISTIC RECIPE ───
    let actions: readonly PlannedAction[] = getRecipe(snapshot, classification);
    let tier: "heuristic" | "llm" | "agent" = "heuristic";

    if (actions.length > 0) {
      logger.info(`[iter ${iteration}] Recipe (${actions.length} actions): ${actions.map((a) => `${a.type}:${a.label}${a.value ? `="${a.value}"` : ""}`).join(", ")}`);
    } else {
      // Debug: log form/element info to understand why no recipe was generated
      const formFieldCount = snapshot.forms.flatMap((f) => f.fields).length;
      const inputElements = snapshot.elements.filter((el) => el.tag === "input").length;
      logger.info(`[iter ${iteration}] Empty recipe — forms: ${snapshot.forms.length} (${formFieldCount} fields), input elements: ${inputElements}, elements total: ${snapshot.elements.length}`);
    }

    // ─── TIER 1 → TIER 2 escalation (empty recipe) ───
    if (actions.length === 0 && claude) {
      tier = "llm";
      logger.info(`[iter ${iteration}] No heuristic recipe — asking LLM (Tier 2)`);
      llmCallCount++;
      const llmResult = await askLlm(
        claude,
        snapshot,
        url,
        failedActions,
        [...session.getVisitedUrls()],
        logger,
      );

      if (llmResult.isTerminal) {
        terminalUrls.add(url);
        logger.info(`[iter ${iteration}] LLM says terminal — popping branch`);
        if (!await popAndNavigateBranch(page, branchStack, config, logger, terminalUrls)) {
          break;
        }
        consecutiveStuck = 0;
        continue;
      }

      actions = llmResult.actions;
    }

    // ─── Push alternate branches to stack (any page type, heuristic tier only) ───
    // Skip quiz pages: quiz option buttons are answers to the current question,
    // not alternate funnel paths. Pushing them as branches causes 37+ useless pops.
    if (tier === "heuristic" && actions.length > 0 && classification.pageType !== "quiz") {
      collectBranches(snapshot, url, actions, branchStack, everStackedSelectors, session, logger);
    }

    // ─── SAME-RECIPE LOOP DETECTION ───
    // If we're generating the same recipe at the same URL repeatedly,
    // the actions aren't working (e.g., missing a required checkbox,
    // validation failing silently). Skip action execution and go
    // straight to Tier 3 instead of wasting iterations.
    const recipeFingerprint = actions
      .map((a) => `${a.type}:${a.label}:${a.value ?? ""}`)
      .join("|");

    if (
      url === lastRecipeUrl &&
      recipeFingerprint === lastRecipeFingerprint &&
      recipeFingerprint !== ""
    ) {
      sameRecipeRepeatCount++;
    } else {
      sameRecipeRepeatCount = 0;
    }
    lastRecipeFingerprint = recipeFingerprint;
    lastRecipeUrl = url;

    if (sameRecipeRepeatCount >= 2) {
      logger.info(
        `[iter ${iteration}] Same recipe at same URL ${sameRecipeRepeatCount + 1} times — skipping to Tier 3`,
      );
      // Jump directly to Tier 3 (below), skipping action execution
      // by clearing actions so the execute block is skipped
      actions = [];
    }

    // ─── EXECUTE ACTIONS (Tier 1 or Tier 2) ───
    if (actions.length > 0) {
      const snapshotBefore = snapshot;
      const urlBefore = page.url();
      let anySuccess = false;

      for (const action of actions) {
        const success = await executeAction(page, action, config, logger);
        if (success) {
          anySuccess = true;
        } else {
          failedActions.push(`${action.type}:${action.label}`);
          session.recordFailure(action.type, action.selector);
        }
      }

      if (anySuccess) {
        await waitForSettle(page, config.waitAfterClick);
        await preparePageForCrawling(page);

        const urlAfter = page.url();
        const snapshotAfter = await extractPageSnapshot(page);
        const diff = snapshotDiff(snapshotBefore, snapshotAfter);
        const overlay = await detectOverlay(page);

        const pageChanged =
          urlBefore !== urlAfter || diff.structureChanged || overlay !== null;

        if (pageChanged) {
          if (overlay) {
            logger.info(`[iter ${iteration}] Overlay detected: ${overlay.type}`);
          }
          await dismissPopups(page);
          consecutiveStuck = 0;
          continue; // Progress! Next iteration captures the new state
        }

        // Fill+click with no page change: the submit button may still be
        // disabled (React state update timing). Wait and retry the clicks.
        const hadFill = actions.some((a) => a.type === "fill");
        const clickActions = actions.filter((a) => a.type === "click");
        if (hadFill && clickActions.length > 0) {
          let retrySuccess = false;
          for (let retry = 1; retry <= 3; retry++) {
            logger.info(`[iter ${iteration}] Retrying clicks after fill (attempt ${retry}/3)`);
            await page.waitForTimeout(1000);
            for (const ca of clickActions) {
              await executeAction(page, ca, config, logger);
            }
            await waitForSettle(page, config.waitAfterClick);
            const retrySnap = await extractPageSnapshot(page);
            const retryDiff = snapshotDiff(snapshotBefore, retrySnap);
            const retryOverlay = await detectOverlay(page);
            if (page.url() !== urlBefore || retryDiff.structureChanged || retryOverlay !== null) {
              logger.info(`[iter ${iteration}] Click retry ${retry} succeeded`);
              if (retryOverlay) {
                logger.info(`[iter ${iteration}] Overlay detected on retry: ${retryOverlay.type}`);
              }
              await dismissPopups(page);
              consecutiveStuck = 0;
              retrySuccess = true;
              break;
            }
          }
          if (retrySuccess) continue;
        }
      }

      // Actions executed but no page change — try Tier 2 LLM before Tier 3
      if (tier === "heuristic" && claude) {
        logger.info(`[iter ${iteration}] Tier 1 actions produced no change — trying LLM (Tier 2)`);
        llmCallCount++;
        const actionSummary = actions
          .map((a) => `${a.type}:${a.label}${a.value ? `="${a.value}"` : ""}`)
          .join(", ");
        const freshSnapshot = await extractPageSnapshot(page);
        const llmResult = await askLlm(
          claude,
          freshSnapshot,
          page.url(),
          failedActions,
          [...session.getVisitedUrls()],
          logger,
          `Heuristic recipe [${actionSummary}] was executed but produced no visible page change. Suggest different actions.`,
        );

        if (llmResult.isTerminal) {
          terminalUrls.add(page.url());
          logger.info(`[iter ${iteration}] LLM (Tier 2 re-consult) says terminal — popping branch`);
          if (!await popAndNavigateBranch(page, branchStack, config, logger, terminalUrls)) {
            break;
          }
          consecutiveStuck = 0;
          continue;
        }

        if (llmResult.actions.length > 0) {
          const urlBeforeLlm = page.url();
          let llmAnySuccess = false;
          for (const action of llmResult.actions) {
            const success = await executeAction(page, action, config, logger);
            if (success) llmAnySuccess = true;
            else {
              failedActions.push(`${action.type}:${action.label}`);
              session.recordFailure(action.type, action.selector);
            }
          }

          if (llmAnySuccess) {
            await waitForSettle(page, config.waitAfterClick);
            await preparePageForCrawling(page);
            const urlAfterLlm = page.url();
            const snapAfterLlm = await extractPageSnapshot(page);
            const diffLlm = snapshotDiff(freshSnapshot, snapAfterLlm);
            const overlayLlm = await detectOverlay(page);
            const llmPageChanged =
              urlBeforeLlm !== urlAfterLlm || diffLlm.structureChanged || overlayLlm !== null;

            if (llmPageChanged) {
              logger.info(`[iter ${iteration}] Tier 2 LLM actions produced progress`);
              await dismissPopups(page);
              consecutiveStuck = 0;
              continue;
            }
          }
        }
        // Tier 2 also failed — fall through to Tier 3
      }
    }

    // ─── TIER 3: AGENT LOOP (when Tier 1+2 both failed) ───
    if (claude && agentCallCount < MAX_AGENT_ESCALATIONS) {
      logger.info(`[iter ${iteration}] Escalating to agent loop (Tier 3, call ${agentCallCount + 1}/${MAX_AGENT_ESCALATIONS})`);
      agentCallCount++;
      const agentResult = await escalateToAgent({
        claude,
        page,
        store,
        session,
        logger,
        config,
        url,
        failedActions,
      });

      if (agentResult.madeProgress) {
        consecutiveStuck = 0;
        sameRecipeRepeatCount = 0;
        lastRecipeFingerprint = "";
        await dismissPopups(page);
        continue; // Resume heuristic loop from whatever state agent left
      }
    } else if (claude && agentCallCount >= MAX_AGENT_ESCALATIONS) {
      logger.info(`[iter ${iteration}] Agent escalation cap reached (${MAX_AGENT_ESCALATIONS}) — skipping Tier 3`);
    }

    // ─── ALL TIERS FAILED ───
    consecutiveStuck++;
    logger.info(
      `[iter ${iteration}] All tiers failed (consecutiveStuck=${consecutiveStuck})`,
    );

    if (consecutiveStuck >= MAX_CONSECUTIVE_STUCK) {
      logger.info(`${MAX_CONSECUTIVE_STUCK} consecutive stuck — popping branch or ending`);
    }

    if (!await popAndNavigateBranch(page, branchStack, config, logger, terminalUrls)) {
      logger.info("No more branches — ending crawl");
      break;
    }
    // Branch navigation succeeded — reset counters
    consecutiveStuck = 0;
    sameRecipeRepeatCount = 0;
    lastRecipeFingerprint = "";
  }

  logger.info(
    `Heuristic crawl done: ${iteration} iterations, ${llmCallCount} LLM calls, ${agentCallCount} agent calls, ${session.getPages().length} pages captured`,
  );
}

// ─── Helpers ───

/**
 * Execute a single planned action using the existing action executors.
 */
async function executeAction(
  page: Page,
  action: PlannedAction,
  config: { readonly waitAfterClick: number },
  logger: CrawlerLogger,
): Promise<boolean> {
  if (action.type === "fill") {
    const llmAction: LlmAction = {
      kind: "fill",
      selector: action.selector,
      label: action.label,
      value: action.value,
      fillType: action.fillType ?? "text",
    };
    return executeFillAction(page, llmAction, logger);
  }

  // click
  const llmAction: LlmAction = {
    kind: "advance",
    selector: action.selector,
    label: action.label,
    fillType: "click",
  };
  return executeAdvanceAction(page, llmAction, config.waitAfterClick, logger);
}

/**
 * Strip fragment (hash) from a URL for dedup comparison.
 * `https://example.com/#about` → `https://example.com/`
 */
function stripHash(url: string): string {
  try {
    const u = new URL(url);
    u.hash = "";
    return u.toString();
  } catch {
    return url;
  }
}

/**
 * Collect alternate branches from the current page and push them
 * onto the exploration stack for later traversal.
 * Uses negative-filter scoring (scoreLink) so normal navigation links
 * like "Klientai" are discovered, while noise (FAQ, blog, social) is excluded.
 *
 * `everStacked` is a persistent set (lives for the entire crawl) that
 * prevents the same selector from being pushed more than once — fixing
 * the infinite loop where popped branches were re-pushed.
 */
function collectBranches(
  snapshot: PageSnapshot,
  currentUrl: string,
  currentActions: readonly PlannedAction[],
  stack: BranchEntry[],
  everStacked: Set<string>,
  session: CrawlSession,
  logger: CrawlerLogger,
): void {
  const currentSelectors = new Set(currentActions.map((a) => a.selector));
  const currentUrlBase = stripHash(currentUrl);

  // Score all clickable elements
  const candidates: BranchEntry[] = [];
  for (const el of snapshot.elements) {
    if (!el.text) continue;
    if (el.tag !== "button" && el.tag !== "a" && !el.href) continue;
    if (currentSelectors.has(el.selector)) continue;
    if (everStacked.has(el.selector)) continue;

    // Skip same-page hash links (e.g. #about, #contact on a single-page site)
    if (el.href && stripHash(el.href) === currentUrlBase && el.href.includes("#")) continue;

    const score = scoreLink(el.text, el.href);
    if (score <= 0) continue;

    // Don't re-explore visited URLs
    if (el.href && session.hasVisitedUrl(el.href)) continue;

    candidates.push({
      url: currentUrl,
      selector: el.selector,
      label: el.text,
      score,
    });
  }

  // Also add links as branches
  for (const link of snapshot.links) {
    if (session.hasVisitedUrl(link.href)) continue;
    if (everStacked.has(link.selector)) continue;
    // Skip same-page hash links
    if (stripHash(link.href) === currentUrlBase && link.href.includes("#")) continue;
    const score = scoreLink(link.text, link.href);
    if (score <= 0) continue;
    candidates.push({
      url: link.href,
      selector: link.selector,
      label: link.text,
      score,
    });
  }

  // Sort by score descending, push in reverse (so highest pops first)
  candidates.sort((a, b) => b.score - a.score);
  const toAdd = candidates.slice(0, 5); // Cap at 5 branches

  if (toAdd.length > 0) {
    logger.info(
      `Pushed ${toAdd.length} branches: ${toAdd.map((b) => `"${b.label}" (${b.score})`).join(", ")}`,
    );
    // Push in reverse so highest-score pops first
    for (let i = toAdd.length - 1; i >= 0; i--) {
      stack.push(toAdd[i]!);
      everStacked.add(toAdd[i]!.selector);
    }
  }
}

/**
 * Pop the next branch from the stack and navigate to it.
 * Returns false if the stack is empty.
 */
async function popAndNavigateBranch(
  page: Page,
  stack: BranchEntry[],
  config: { readonly waitAfterClick: number },
  logger: CrawlerLogger,
  saturatedUrls?: ReadonlySet<string>,
): Promise<boolean> {
  while (stack.length > 0) {
    const branch = stack.pop()!;
    logger.info(
      `Popping branch: "${branch.label}" at ${branch.url}`,
    );

    try {
      const currentUrl = page.url();

      // If branch is at a different URL, navigate there first
      if (branch.url !== currentUrl && branch.url.startsWith("http")) {
        await page.goto(branch.url, {
          waitUntil: "domcontentloaded",
          timeout: 30_000,
        });
        await waitForSettle(page, config.waitAfterClick);
        await preparePageForCrawling(page);
        await dismissPopups(page);
      }

      // Try clicking the branch element
      const action: LlmAction = {
        kind: "advance",
        selector: branch.selector,
        label: branch.label,
        fillType: "click",
      };
      const success = await executeAdvanceAction(
        page,
        action,
        config.waitAfterClick,
        logger,
      );

      if (success) {
        await preparePageForCrawling(page);
        await dismissPopups(page);

        // If we landed on a saturated/terminal URL, skip and try next branch
        const landedUrl = page.url();
        if (saturatedUrls?.has(landedUrl)) {
          logger.info(`Branch "${branch.label}" landed on saturated URL ${landedUrl} — skipping`);
          continue;
        }

        return true;
      }

      // If click failed, try navigating to the URL directly (for links)
      if (branch.url.startsWith("http") && branch.url !== currentUrl) {
        await page.goto(branch.url, {
          waitUntil: "domcontentloaded",
          timeout: 30_000,
        });
        await waitForSettle(page, config.waitAfterClick);
        await preparePageForCrawling(page);
        await dismissPopups(page);

        // Same saturated check for direct navigation
        const landedUrl = page.url();
        if (saturatedUrls?.has(landedUrl)) {
          logger.info(`Branch "${branch.label}" landed on saturated URL ${landedUrl} — skipping`);
          continue;
        }

        return true;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.warning(`Branch "${branch.label}" failed: ${msg}`);
      // Try next branch
    }
  }

  return false;
}
