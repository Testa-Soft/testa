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
} from "./actions.js";
import { settlePage } from "../browser/settle-page.js";
import { registerOverlayMonitor } from "../browser/overlay-monitor.js";
import { attachPspSensor, type PspSensor } from "./psp-sensor.js";
import { detectOverlay } from "./detect-overlay.js";
import { classifyPage, detectAuthPage } from "./page-classifier.js";
import { isAllowedNavigation } from "./url-policy.js";
import { getRecipe, scoreBranch, scoreCta, branchTier, type PlannedAction } from "./action-recipes.js";
import { capturePage, type CaptureResult } from "./capture-page.js";
import { askLlm } from "./llm-fallback.js";
import { LlmUnavailableError } from "../../../core/errors.js";
import { escalateToAgent, type Tier2Attempt } from "./agent-escalation.js";
import { maybeDispatchSubagent } from "../subagents/dispatch.js";
import type { TranscriptCollector } from "./transcript.js";
import type { LlmAction } from "../schemas.js";

/** Max consecutive stuck iterations before popping branch or ending. */
const MAX_CONSECUTIVE_STUCK = 3;

/** Max LLM re-consult attempts in a single Tier 2 chain. */
const MAX_TIER2_ATTEMPTS = 5;

/** Max agent loop escalations per crawl (each costs ~$0.05-0.20). */
const MAX_AGENT_ESCALATIONS = 3;

/**
 * Max specialized subagent dispatches per crawl. Each is a full agent loop, so
 * this is the dominant added cost; held at 2 (one proactive walk + one retry)
 * because each dispatch is a fresh, context-free agent — fragmenting the
 * buy-walk across many short dispatches neither completes it faster nor stays
 * within the per-site time budget (a 4-dispatch noreo run blew its 300s perf
 * guard at 329s without converging). Two coherent attempts is the bound.
 */
const MAX_SUBAGENT_DISPATCHES = 2;

/** Max iterations without capturing a new page before bailing. */
const MAX_ITERATIONS_WITHOUT_CAPTURE = 10;

/** Max times the same URL can be visited before we consider it a loop. */
const MAX_URL_VISITS = 3;

/**
 * Global cap on SECONDARY branches (any non-CTA navigation link — content
 * links, header/footer/nav) followed across the whole crawl. Primary
 * main-content CTAs are uncapped; this bounds the "explore everything else"
 * pool so the crawl can't spider into SEO link-farms. "As few new directions
 * as possible."
 */
const MAX_SECONDARY_BRANCHES = 6;

/** Max branches pushed from a single page (any tier). */
const PER_PAGE_BRANCH_CAP = 4;

/**
 * Once the conversion funnel is entered (a dedicated email/signup capture or
 * a payment terminal), capture at most this many more pages before stopping.
 * This is a backstop against post-funnel content wandering — the primary
 * mechanism is halting secondary-branch collection on funnel entry — so it is
 * set generously to avoid truncating a legitimate checkout tail.
 */
const FUNNEL_TAIL_PAGES = 15;

/** Start thinning quiz captures after this many consecutive quiz pages. */
const QUIZ_PRUNE_AFTER = 3;

/** In a quiz run, capture every Nth page (1st, 6th, 11th, ...). */
const QUIZ_SAMPLE_EVERY = 5;

/** Minimum quiz pages in session before budget recovery pruning kicks in. */
const QUIZ_PRUNE_MIN = 5;

/** How many of the most recent quiz pages to always preserve during pruning. */
const QUIZ_KEEP_LAST = 2;

/**
 * Consecutive stuck branch-pops (no capture in between) before we
 * declare "running in circles" and end the crawl. Counts only stuck
 * pops — terminal-triggered pops are good signal and never increment.
 */
const MAX_STUCK_POPS_IN_A_ROW = 2;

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
  /**
   * Hard wall-clock budget. When exceeded, the loop exits gracefully
   * and the caller receives whatever pages were captured. Undefined
   * means no time bound — preserves legacy behavior.
   */
  readonly maxDurationMs?: number;
  /**
   * Early-exit page count. When `session.getPages().length` reaches
   * `min(enoughPages, session.maxPages)`, the loop exits even if other
   * budgets remain. Undefined means no early-exit — preserves legacy
   * behavior of filling the page budget.
   */
  readonly enoughPages?: number;
  readonly transcript?: TranscriptCollector;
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
    maxDurationMs,
    enoughPages,
  } = opts;

  const loopStartedAt = Date.now();
  const enoughPagesEffective =
    enoughPages !== undefined
      ? Math.min(enoughPages, session.maxPages)
      : undefined;

  let iteration = 0;
  let consecutiveStuck = 0;
  let llmCallCount = 0;
  // Transport-level LLM failures across the whole crawl (unreachable provider),
  // NOT "no action found". If the crawl ends near-empty with these > 0, it was
  // broken by an LLM outage — surface it so the job queue can retry with backoff.
  let crawlLlmErrors = 0;
  let lastCrawlLlmError: string | undefined;
  let agentCallCount = 0;
  let subagentDispatchCount = 0;
  let lastCaptureIteration = 0;
  let stuckPopsInARow = 0;
  let quizRunLength = 0;
  const failedActions: string[] = [];

  // Per-state dedup for PROACTIVE subagent dispatch — don't re-dispatch the
  // same product/cart state every iteration. Keyed by (url + headings) so a
  // genuinely new commerce state (different product, the cart drawer) can still
  // dispatch. The stuck-escalation path is bounded by MAX_SUBAGENT_DISPATCHES
  // and the consecutive-stuck logic instead.
  const proactivelyDispatchedStates = new Set<string>();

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
  // Crawl-level budget for SECONDARY (non-CTA) branches — bounds content/SEO
  // exploration. Mutable; decremented as secondary branches are stacked.
  const branchCaps = { secondaryRemaining: MAX_SECONDARY_BRANCHES };
  // Funnel focus: once we reach an email-capture/signup step, we stop chasing
  // secondary directions and let the funnel walk to its end (+ FUNNEL_TAIL_PAGES).
  let funnelEntered = false;
  let pagesAtFunnelEntry = 0;
  // URLs where we found terminal pages — skip immediately on revisit
  const terminalUrls = new Set<string>();
  // Per-URL visit counter — breaks cross-URL loops (e.g. checkout→payment→plan→checkout)
  // Only incremented when headings match the previous visit (real loop).
  // When headings differ (SPA quiz advancing), we see a different state — not a loop.
  const urlVisitCount = new Map<string, number>();
  const urlLastHeadings = new Map<string, string>();

  // Passive terminal sensor + background overlay monitor — attached ONCE and
  // operate page-globally for the whole crawl (Stage 2 & 3 of the settle
  // primitive). The PSP sensor records payment-surface evidence per page state;
  // the overlay monitor auto-dismisses delayed consent/promo modals.
  const pspSensor = attachPspSensor(page, logger);
  await registerOverlayMonitor(page, logger);

  // Navigate to start URL
  logger.info(`Navigating to ${startUrl}`);
  await page.goto(startUrl, { waitUntil: "domcontentloaded", timeout: 30_000 });
  await settlePage(page, { logger, network: { capMs: 12_000 } });

  while (iteration < maxIterations) {
    iteration++;
    // Reset per-iteration active-state flag so we capture at most once per
    // page per iteration (only when the page stays on the same step after action).
    let activeStateCapturedThisPage = false;
    // At most one subagent dispatch per iteration — the proactive block claims
    // it first; the stuck-escalation block skips if already tried this iteration.
    let subagentTriedThisIteration = false;

    // Wall-clock budget — exit gracefully with whatever was captured.
    // Defends against slow funnels (disabled buttons, iframe traps,
    // multi-step third-party signups) by bounding total time.
    if (
      maxDurationMs !== undefined &&
      Date.now() - loopStartedAt > maxDurationMs
    ) {
      logger.info(
        `Wall-clock budget reached (${maxDurationMs}ms) — ending crawl with ${session.getPages().length} pages captured`,
      );
      break;
    }

    // "Good enough" early-exit — once we have a useful funnel sample
    // AND we've already reached at least one terminal (checkout /
    // payment / signup) page, stop chasing alternate branches.
    //
    // The terminal-found guard is critical: without it, this exits
    // mid-funnel for sites with deep quizzes (bioma's 19-question quiz
    // hit page 12 right when Q19 was about to transition to checkout)
    // and we never see what comes after the quiz. With the guard, we
    // keep crawling until we either reach checkout/payment OR hit
    // session.maxPages.
    if (
      enoughPagesEffective !== undefined &&
      session.getPages().length >= enoughPagesEffective &&
      session.getStats().terminalsFound > 0
    ) {
      logger.info(
        `Captured ${session.getPages().length} pages (≥ enoughPages=${enoughPagesEffective}) with ${session.getStats().terminalsFound} terminal(s) found — ending crawl early`,
      );
      break;
    }

    // Funnel-tail stop: once the conversion funnel was entered, capture a
    // bounded tail (the rest of the quiz/checkout) then stop — don't wander
    // back into content/SEO pages. (Ratepunk has no card-payment terminal, so
    // the terminal-based early-exit above never fires; this is what stops it.)
    if (
      funnelEntered &&
      session.getPages().length - pagesAtFunnelEntry >= FUNNEL_TAIL_PAGES
    ) {
      logger.info(
        `Funnel entered + ${FUNNEL_TAIL_PAGES} more pages captured — ending crawl`,
      );
      break;
    }

    if (session.hasReachedPageCap()) {
      // ─── LAYER 2: BUDGET RECOVERY PRUNING ───
      // If page cap is hit but no terminals found, prune redundant quiz
      // pages to free budget for reaching checkout/payment pages.
      const stats = session.getStats();
      if (stats.terminalsFound === 0) {
        const quizCount = session.getPages().filter(
          (p) => p.pageType === "quiz" && !p.isTerminal,
        ).length;
        if (quizCount > QUIZ_PRUNE_MIN) {
          const pruned = session.pruneQuizPages(QUIZ_SAMPLE_EVERY, QUIZ_KEEP_LAST);
          if (pruned > 0) {
            logger.info(
              `Page cap reached with 0 terminals — pruned ${pruned} quiz pages, freed ${pruned} slots — continuing`,
            );
            continue; // Re-enter loop with freed budget
          }
        }
      }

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
      stuckPopsInARow++;
      if (stuckPopsInARow >= MAX_STUCK_POPS_IN_A_ROW) {
        logger.info(
          `Running in circles — ${stuckPopsInARow} stuck branch pops without progress, ending crawl with ${session.getPages().length} pages`,
        );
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

    // ─── OFF-ORIGIN GUARD ───
    // The crawl drifted off the start site (e.g. a "Download" link to the
    // Chrome Web Store, or a third-party "Sign in with Google"). Don't
    // capture or explore it — mark saturated and pop back. This is the
    // backstop that catches drift from ANY source (branch pop, LLM click,
    // redirect); collectBranches also filters off-origin links up front.
    if (!isAllowedNavigation(url, startUrl)) {
      logger.info(`[iter ${iteration}] Off-origin (${url}) — not exploring; popping branch`);
      terminalUrls.add(url);
      if (!await popAndNavigateBranch(page, branchStack, config, logger, terminalUrls)) {
        logger.info("No more branches — ending crawl");
        break;
      }
      consecutiveStuck = 0;
      continue;
    }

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

    // ─── SNAPSHOT ───
    // Taken before URL loop detection so we can compare headings
    // to distinguish SPA progress from real loops.
    const snapshot = await extractPageSnapshot(page);

    // ─── URL LOOP DETECTION ───
    // Break out if we keep revisiting the same URL with the SAME content.
    // SPA quizzes (makeheadway, etc.) reuse a single URL but change headings
    // on each step — those are genuine progress, not loops.
    const currentHeadings = snapshot.headings.join("|");
    const lastHeadings = urlLastHeadings.get(url);
    const isStaleRevisit = lastHeadings !== undefined && lastHeadings === currentHeadings;
    urlLastHeadings.set(url, currentHeadings);

    if (isStaleRevisit) {
      const visitCount = (urlVisitCount.get(url) ?? 0) + 1;
      urlVisitCount.set(url, visitCount);
      if (visitCount > MAX_URL_VISITS) {
        terminalUrls.add(url); // Prevent future visits via terminal fast-path + branch skip
        logger.info(`[iter ${iteration}] URL visited ${visitCount} times with same content — marking saturated`);
        if (!await popAndNavigateBranch(page, branchStack, config, logger, terminalUrls)) {
          break;
        }
        stuckPopsInARow++;
        if (stuckPopsInARow >= MAX_STUCK_POPS_IN_A_ROW) {
          logger.info(
            `Running in circles — ${stuckPopsInARow} stuck branch pops without progress, ending crawl with ${session.getPages().length} pages`,
          );
          break;
        }
        consecutiveStuck = 0;
        continue;
      }
    }

    // ─── CAPTURE (always try to capture the current state) ───
    const classification = classifyPage(snapshot, url);
    logger.info(
      `[iter ${iteration}] Classified: ${classification.pageType} (${(classification.confidence * 100).toFixed(0)}%)${classification.subType ? ` / ${classification.subType}` : ""} — ${classification.signals.join(", ")}`,
    );

    // Also detect payment overlays (Stripe iframes, etc.) — these are terminal
    const paymentOverlay = await detectOverlay(page);
    // Only halt as terminal when there is real payment DOM evidence — not just
    // a /checkout URL match. A plan-selection page at /checkout (e.g. Bioma's
    // supply picker) scores as "checkout" via the URL signal alone (+0.25) but
    // has no billing/card fields yet; the actual payment form is one click
    // further. Stripe/iframe-embedded checkouts (no DOM fields) are caught by
    // the separate paymentOverlay check below.
    const hasPaymentDomEvidence = classification.signals.some(
      (s) =>
        s.startsWith("payment fields") ||
        s.startsWith("pay button") ||
        s === "checkout heading",
    );
    // PSP network evidence: a payment surface (Stripe/Adyen/PayPal/Primer/
    // Shopify-vault iframe or payment-API call) loaded on THIS page state.
    // Decouples "is terminal" from DOM classification AND from which tier
    // reached the page — records perfectbody's Primer /payment and a Shopify
    // card step regardless of how they classify.
    const pspEvidence = pspSensor.hasEvidence();
    const isTerminal =
      (classification.pageType === "checkout" && hasPaymentDomEvidence) ||
      paymentOverlay?.type === "payment_iframe" ||
      pspEvidence;

    // ─── AUTH PAGE DETECTION ───
    // Login/signup pages are conversion dead-ends (captcha / existing-account
    // gates). We capture them as funnel states but never fill/submit them, and
    // pop the branch to keep chasing the purchase path. Checkout always wins,
    // so this is only consulted for non-terminal pages.
    const authType = isTerminal ? null : detectAuthPage(snapshot, url);

    // ─── LAYER 1: QUIZ THINNING ───
    // Track consecutive quiz pages. After a threshold, skip captures for
    // redundant quiz pages — the quiz still advances (actions execute below),
    // we just don't burn a page slot on every question.
    if (classification.pageType === "quiz") {
      quizRunLength++;
    } else {
      quizRunLength = 0;
    }

    // Only thin quiz captures when the budget is running low (≥70% consumed).
    // Under 70% budget: every quiz page is captured.
    // At 70%+: sample every Nth quiz page to preserve budget for checkout/payment.
    // At 100%: Layer 2 reactive pruning kicks in as a last resort.
    const budgetUsedFraction = session.getPages().length / session.maxPages;
    const nearBudgetLimit = budgetUsedFraction >= 0.7;

    const shouldSkipQuizCapture =
      nearBudgetLimit &&
      classification.pageType === "quiz" &&
      quizRunLength > QUIZ_PRUNE_AFTER &&
      quizRunLength % QUIZ_SAMPLE_EVERY !== 1 && // keep 1st, 6th, 11th, ...
      !isTerminal;

    let captureResult: CaptureResult;

    if (shouldSkipQuizCapture) {
      logger.info(
        `[iter ${iteration}] Quiz page ${quizRunLength} in run — skipping capture (sampling every ${QUIZ_SAMPLE_EVERY}th)`,
      );
      captureResult = { captured: false, alreadyCaptured: false, capReached: false };
    } else {
      try {
        captureResult = await capturePage({
          page,
          store,
          session,
          logger,
          config,
          pageType: isTerminal ? "checkout" : (authType ?? classification.pageType),
          isTerminal,
          reasoning: isTerminal && paymentOverlay?.type === "payment_iframe"
            ? `Payment iframe detected: ${paymentOverlay.text}`
            : isTerminal && pspEvidence
              ? `PSP payment surface: ${pspSensor.hosts().join(", ")}`
              : authType
                ? `${authType} page — captured, not submitting (deferred conversion dead-end)`
                : `Heuristic: ${classification.signals.join(", ")}`,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        logger.warning(`[iter ${iteration}] Screenshot failed, skipping page: ${msg}`);
        consecutiveStuck++;
        continue;
      }
    }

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

    // ─── FUNNEL-ENTRY DETECTION ───
    // "Funnel entered" = we reached a real PAYMENT/CHECKOUT terminal. Only
    // then do we focus on the funnel tail and stop collecting secondary
    // directions. Payment/checkout is the goal — keep hunting for it.
    //
    // Deliberately NOT triggered by:
    //  - signup pages — signup is a FALLBACK terminal, captured but
    //    deprioritized; reaching it must not stop the hunt for checkout.
    //  - email forms — newsletter boxes / footer signups / Shopify coupon
    //    popups all have email forms but are not the conversion path.
    // General over-exploration is bounded by the secondary-branch cap instead.
    if (!funnelEntered && captureResult.captured && isTerminal) {
      funnelEntered = true;
      pagesAtFunnelEntry = session.getPages().length;
      logger.info(
        `[iter ${iteration}] Funnel entered (checkout/payment) — focusing on funnel tail; halting secondary branch exploration`,
      );
    }

    // ─── TERMINAL CHECK ───
    if (isTerminal) {
      terminalUrls.add(url);
      const terminalReason =
        paymentOverlay?.type === "payment_iframe"
          ? "payment iframe"
          : pspEvidence
            ? `PSP: ${pspSensor.hosts().join(",")}`
            : "checkout";
      logger.info(`[iter ${iteration}] Terminal page found (${terminalReason})`);
      // Try next branch
      if (!await popAndNavigateBranch(page, branchStack, config, logger, terminalUrls)) {
        logger.info("No more branches to explore");
        break;
      }
      consecutiveStuck = 0;
      continue;
    }

    // ─── AUTH PAGE: capture-but-don't-submit ───
    // We've captured the login/signup screenshot above. Never fill or submit
    // it — that just trips captchas/email-verification and burns the crawl.
    // Mark the URL saturated and pop the branch so the conversion path wins.
    // This is treated as PROGRESS (a captured state), not a stuck pop, so it
    // never counts toward the "running in circles" end-crawl check.
    if (authType) {
      terminalUrls.add(url);
      logger.info(
        `[iter ${iteration}] ${authType} page — captured, not submitting; popping branch to keep chasing the conversion path`,
      );
      if (!await popAndNavigateBranch(page, branchStack, config, logger, terminalUrls)) {
        logger.info("No more branches — ending crawl");
        break;
      }
      consecutiveStuck = 0;
      continue;
    }

    // ─── SPECIALIZED SUBAGENT DISPATCH (proactive) ───
    // Before the generic recipe/LLM tiers run, check whether THIS page is a
    // strong commerce-action surface (a product / cart / checkout). If so,
    // hand off to the specialized buy-walk subagent rather than letting the
    // generic "form" recipe submit a newsletter box (the noreo failure mode).
    //
    // Gated by a HIGH confidence threshold (PROACTIVE_THRESHOLD) + per-state
    // dedup: a quiz/landing/SaaS page — even one hosted on a Shopify theme —
    // produces no commerce-ACTION signal and is never pulled into the buy-walk,
    // so the funnel/landing crawl is not regressed.
    if (claude && subagentDispatchCount < MAX_SUBAGENT_DISPATCHES) {
      const stateKey = `${url}::${currentHeadings}`;
      if (!proactivelyDispatchedStates.has(stateKey)) {
        const entry = opts.transcript?.startEntry(3, iteration, url);
        const dispatch = await maybeDispatchSubagent({
          claude, page, snapshot, store, session, logger, config,
          url, failedActions, mode: "proactive", iteration,
          onRound: entry?.onRound,
        });
        entry?.finish();

        if (dispatch.dispatched) {
          subagentDispatchCount++;
          subagentTriedThisIteration = true;
          proactivelyDispatchedStates.add(stateKey);
          // A payment surface may have loaded during the walk — back-patch the
          // page the subagent just captured to a terminal.
          if (pspSensor.hasEvidence()) {
            const landed = page.url();
            if (session.promoteLastPageToTerminal(landed, `PSP payment surface: ${pspSensor.hosts().join(", ")}`)) {
              logger.info(`[iter ${iteration}] Promoted subagent-captured page to terminal`);
            }
            terminalUrls.add(landed);
          }
          if (dispatch.madeProgress) {
            consecutiveStuck = 0;
            sameRecipeRepeatCount = 0;
            lastRecipeFingerprint = "";
            continue;
          }
          // Dispatched but no progress → fall through to the generic tiers.
        }
      }
    }

    // ─── TIER 1: HEURISTIC RECIPE ───
    const actions: readonly PlannedAction[] = getRecipe(snapshot, classification);

    if (actions.length > 0) {
      logger.info(`[iter ${iteration}] Recipe (${actions.length} actions): ${actions.map((a) => `${a.type}:${a.label}${a.value ? `="${a.value}"` : ""}`).join(", ")}`);
    } else {
      // Debug: log form/element info to understand why no recipe was generated
      const formFieldCount = snapshot.forms.flatMap((f) => f.fields).length;
      const inputElements = snapshot.elements.filter((el) => el.tag === "input").length;
      logger.info(`[iter ${iteration}] Empty recipe — forms: ${snapshot.forms.length} (${formFieldCount} fields), input elements: ${inputElements}, elements total: ${snapshot.elements.length}`);
    }

    // ─── TIER 1 → TIER 2 ESCALATION ───
    let tier2Attempts: readonly Tier2Attempt[] = [];

    if (actions.length === 0 && claude) {
      // No heuristic recipe → run Tier 2 chain from scratch
      logger.info(`[iter ${iteration}] No heuristic recipe — running Tier 2 chain`);
      const t2 = await runTier2Chain({
        claude, page, snapshot, pageType: classification.pageType,
        priorAttempts: [], failedActions, session, logger, config,
        transcript: opts.transcript, iteration,
      });
      llmCallCount += t2.attempts.length;
      crawlLlmErrors += t2.llmErrors;
      if (t2.lastLlmError) lastCrawlLlmError = t2.lastLlmError;
      tier2Attempts = t2.attempts;

      if (t2.isTerminal || pspSensor.hasEvidence()) {
        promoteCapturedTerminal(session, url, captureResult, pspSensor, logger, iteration);
        terminalUrls.add(page.url());
        logger.info(`[iter ${iteration}] Tier 2 chain says terminal — popping branch`);
        if (!await popAndNavigateBranch(page, branchStack, config, logger, terminalUrls)) {
          break;
        }
        consecutiveStuck = 0;
        continue;
      }

      if (t2.madeProgress) {
        consecutiveStuck = 0;
        sameRecipeRepeatCount = 0;
        lastRecipeFingerprint = "";
        continue;
      }
      // Fall through to Tier 3

    } else if (actions.length > 0) {
      // ─── Push alternate branches to stack (not quiz — quiz options are answers, not branches) ───
      if (classification.pageType !== "quiz") {
        collectBranches(snapshot, url, startUrl, actions, branchStack, everStackedSelectors, session, logger, funnelEntered, branchCaps);
      }

      // ─── SAME-RECIPE LOOP DETECTION ───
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
        // Skip action execution entirely — fall through to Tier 3
      } else {
        // ─── EXECUTE TIER 1 ACTIONS ───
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
          const settle = await settlePage(page, { logger });

          const urlAfter = page.url();
          const snapshotAfter = await extractPageSnapshot(page);
          const diff = snapshotDiff(snapshotBefore, snapshotAfter);
          const overlay = await detectOverlay(page);

          // A dismissed consent/promo overlay, or a conversion overlay left for
          // capture, both count as progress (the page state changed).
          const pageChanged =
            urlBefore !== urlAfter ||
            diff.structureChanged ||
            overlay !== null ||
            settle.overlay.dismissed ||
            settle.overlay.classification === "conversion";

          if (pageChanged) {
            if (overlay) {
              logger.info(`[iter ${iteration}] Overlay detected: ${overlay.type}`);
            }
            consecutiveStuck = 0;
            continue; // Progress! Next iteration captures the new state
          }

          // ─── POST-INTERACTION ACTIVE STATE CAPTURE ───
          // Page didn't navigate: the action (e.g. quiz answer click) may have
          // activated a previously-greyed CTA. Capture the current visual state
          // so the CRO analysis AI can see BOTH states — pre-selection (full.jpg)
          // and post-selection (full-active.jpg) — and correctly identify that the
          // grey button is an intentional interaction affordance, not a defect.
          if (!activeStateCapturedThisPage && captureResult.captured) {
            const lastPage = session.getPages().at(-1);
            if (lastPage) {
              try {
                const activeBuffer = await page.screenshot({
                  type: "jpeg",
                  quality: 80,
                  fullPage: true,
                });
                // Derive the page slug from the stored relative path.
                // fullPageScreenshot = "pages/3-plan-selection/full.jpg"
                // split("/")[1]      = "3-plan-selection"
                // replace /^\d+-/    = "plan-selection"
                const pageDir = lastPage.fullPageScreenshot.split("/")[1] ?? "";
                const slugPart = pageDir.replace(/^\d+-/, "");
                const activeRef = await store.writeActiveState(
                  lastPage.seq,
                  slugPart,
                  activeBuffer,
                );
                session.patchLastPage({
                  activeStateScreenshot: activeRef.relativePath,
                  activeStateScreenshotAbsolutePath: activeRef.absolutePath,
                });
                activeStateCapturedThisPage = true;
                logger.info(
                  `[iter ${iteration}] Active state captured for page ${lastPage.seq}: ${activeRef.relativePath}`,
                );
              } catch (err) {
                logger.warning(
                  `[iter ${iteration}] Active state capture failed: ${err instanceof Error ? err.message : String(err)}`,
                );
              }
            }
          }

          // Fill+click with no page change: submit button may still be disabled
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

        // Tier 1 actions failed to produce change → run Tier 2 chain with context
        if (claude) {
          const actionSummary = actions
            .map((a) => `${a.type}:${a.label}${a.value ? `="${a.value}"` : ""}`)
            .join(", ");
          logger.info(`[iter ${iteration}] Tier 1 actions produced no change — running Tier 2 chain`);

          const t2 = await runTier2Chain({
            claude, page, snapshot, pageType: classification.pageType,
            priorAttempts: [{ actionSummary, reasoning: "heuristic recipe" }],
            failedActions, session, logger, config,
            transcript: opts.transcript, iteration,
          });
          llmCallCount += t2.attempts.length;
          tier2Attempts = t2.attempts;

          if (t2.isTerminal || pspSensor.hasEvidence()) {
            promoteCapturedTerminal(session, url, captureResult, pspSensor, logger, iteration);
            terminalUrls.add(page.url());
            logger.info(`[iter ${iteration}] Tier 2 chain says terminal — popping branch`);
            if (!await popAndNavigateBranch(page, branchStack, config, logger, terminalUrls)) {
              break;
            }
            consecutiveStuck = 0;
            continue;
          }

          if (t2.madeProgress) {
            consecutiveStuck = 0;
            sameRecipeRepeatCount = 0;
            lastRecipeFingerprint = "";
            continue;
          }
        }
        // Fall through to Tier 3
      }
    }

    // ─── STUCK ESCALATION: specialized subagent first ───
    // The generic tiers failed on this page. If it carries even a WEAK commerce
    // signal (e.g. a bare /products URL the generic LLM couldn't navigate), the
    // specialist buy-walk subagent gets first crack before the generic Tier 3
    // agent. This is the "detect stuck → analyze → hand off to ecommerce" path.
    if (
      claude &&
      !subagentTriedThisIteration &&
      subagentDispatchCount < MAX_SUBAGENT_DISPATCHES
    ) {
      const entry = opts.transcript?.startEntry(3, iteration, url);
      const dispatch = await maybeDispatchSubagent({
        claude, page, snapshot, store, session, logger, config,
        url, failedActions, mode: "stuck", iteration,
        onRound: entry?.onRound,
      });
      entry?.finish();

      if (dispatch.dispatched) {
        subagentDispatchCount++;
        subagentTriedThisIteration = true;
        if (pspSensor.hasEvidence()) {
          const landed = page.url();
          if (session.promoteLastPageToTerminal(landed, `PSP payment surface: ${pspSensor.hosts().join(", ")}`)) {
            logger.info(`[iter ${iteration}] Promoted subagent-captured page to terminal`);
          }
          terminalUrls.add(landed);
        }
        if (dispatch.madeProgress) {
          consecutiveStuck = 0;
          sameRecipeRepeatCount = 0;
          lastRecipeFingerprint = "";
          continue;
        }
        // Dispatched but no progress → fall through to the generic Tier 3 agent.
      }
    }

    // ─── TIER 3: AGENT LOOP (when Tier 1+2 both failed) ───
    if (claude && agentCallCount < MAX_AGENT_ESCALATIONS) {
      logger.info(`[iter ${iteration}] Escalating to agent loop (Tier 3, call ${agentCallCount + 1}/${MAX_AGENT_ESCALATIONS})`);
      agentCallCount++;
      const t3Entry = opts.transcript?.startEntry(3, iteration, url);
      const agentResult = await escalateToAgent({
        claude,
        page,
        store,
        session,
        logger,
        config,
        url,
        failedActions,
        onRound: t3Entry?.onRound,
        tier2Attempts,
      });
      t3Entry?.finish();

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
    stuckPopsInARow++;
    if (stuckPopsInARow >= MAX_STUCK_POPS_IN_A_ROW) {
      logger.info(
        `Running in circles — ${stuckPopsInARow} stuck branch pops without progress, ending crawl with ${session.getPages().length} pages`,
      );
      break;
    }
    // Branch navigation succeeded — reset counters
    consecutiveStuck = 0;
    sameRecipeRepeatCount = 0;
    lastRecipeFingerprint = "";
  }

  pspSensor.detach();

  const pagesCaptured = session.getPages().length;
  const lastUrl = page.url();
  const terminalsFound = session.getStats().terminalsFound;

  // Why did the loop stop? Computed from end state rather than labelling every
  // break site — enough to answer "where did the crawl cut off and why".
  //   llm_unavailable → the navigation LLM hard-failed (post-retry) at least once
  //   max_iterations  → hit the iteration budget
  //   reached_terminal→ found a checkout/payment/signup and wrapped up
  //   no_more_actions → genuine dead-end: nothing left to click, branches exhausted
  const endReason =
    crawlLlmErrors > 0
      ? "llm_unavailable"
      : iteration >= maxIterations
        ? "max_iterations"
        : terminalsFound > 0
          ? "reached_terminal"
          : "no_more_actions";

  // Always log where/why the crawl ended. Goes through the pino child, so it
  // carries the ambient analysis_id / url correlation from the audit run.
  logger.info(
    `Crawl ended: reason=${endReason} at iteration ${iteration}/${maxIterations}, ` +
      `lastUrl=${lastUrl}, pages=${pagesCaptured}, terminals=${terminalsFound}, ` +
      `llmCalls=${llmCallCount}, agentCalls=${agentCallCount}, llmErrors=${crawlLlmErrors}` +
      (lastCrawlLlmError ? `, lastLlmError="${lastCrawlLlmError}"` : ""),
  );

  // Error-driven failure: if the navigation LLM was unreachable at any point
  // (a hard failure that survived the client's own retries — healthy crawls
  // record ZERO of these), the crawl is unreliable regardless of how many
  // pages it happened to grab. Fail loudly (typed, retryable) so the job queue
  // reschedules with backoff instead of shipping a possibly-truncated crawl.
  // A crawl that ends with NO errors is accepted as-is — a genuine 1-page site
  // is a valid result, not a failure.
  if (crawlLlmErrors > 0) {
    throw new LlmUnavailableError(
      `Crawl aborted at iteration ${iteration} (${endReason}): ${crawlLlmErrors} LLM transport ` +
        `failure(s), ${pagesCaptured} page(s) captured, lastUrl=${lastUrl}` +
        (lastCrawlLlmError ? ` — last error: ${lastCrawlLlmError}` : ""),
      crawlLlmErrors,
    );
  }
}

// ─── Tier 2 re-consult chain ───

/**
 * Stricter progress check for the Tier 2 chain. Unlike snapshotDiff
 * (which triggers on ANY label/link/form change), this only detects
 * changes that indicate real page navigation:
 *   - URL changed
 *   - Overlay appeared (payment iframe, popup)
 *   - Headings changed (indicates SPA page transition: quiz step, form step)
 *
 * Element count shifts are NOT checked — they produce false positives
 * from React re-renders, animation state, and CSS toggle effects
 * (e.g., clicking "Male" on a 10-element page shifts enough nodes).
 */
function isSignificantChange(
  baseline: PageSnapshot,
  current: PageSnapshot,
  baselineUrl: string,
  currentUrl: string,
  overlay: { readonly type: string } | null,
  logger?: CrawlerLogger,
): boolean {
  if (currentUrl !== baselineUrl) {
    logger?.info(`    progress: URL changed ${baselineUrl} → ${currentUrl}`);
    return true;
  }
  if (overlay !== null) {
    logger?.info(`    progress: overlay detected: ${overlay.type}`);
    return true;
  }

  const baseHeadings = baseline.headings.join("|");
  const currHeadings = current.headings.join("|");
  if (baseHeadings !== currHeadings) {
    logger?.info(`    progress: headings changed "${baseHeadings}" → "${currHeadings}"`);
    return true;
  }

  const countDiff = Math.abs(current.elements.length - baseline.elements.length);
  logger?.info(`    progress: no significant change (element Δ=${countDiff})`);
  return false;
}

interface Tier2ChainResult {
  readonly madeProgress: boolean;
  readonly isTerminal: boolean;
  readonly attempts: readonly Tier2Attempt[];
  /** Count of attempts where the LLM call itself failed (unreachable), not just "no action". */
  readonly llmErrors: number;
  /** Most recent LLM transport error message, for the cutoff log. */
  readonly lastLlmError?: string;
}

/**
 * Run up to MAX_TIER2_ATTEMPTS LLM calls in a chain, where each call
 * learns from all previous failures. Returns as soon as progress is
 * detected or the budget is exhausted.
 */
async function runTier2Chain(opts: {
  readonly claude: ClaudeClient;
  readonly page: Page;
  readonly snapshot: PageSnapshot;
  readonly pageType: string;
  readonly priorAttempts: readonly Tier2Attempt[];
  readonly failedActions: string[];
  readonly session: CrawlSession;
  readonly logger: CrawlerLogger;
  readonly config: { readonly waitAfterClick: number };
  readonly transcript?: TranscriptCollector;
  readonly iteration: number;
}): Promise<Tier2ChainResult> {
  const {
    claude, page, pageType, failedActions, session, logger, config,
    transcript, iteration,
  } = opts;

  const attempts: Tier2Attempt[] = [...opts.priorAttempts];
  const baselineUrl = page.url();
  const baselineSnapshot = opts.snapshot;
  // Count attempts where the LLM was unreachable (transport/capacity failure)
  // vs. genuinely returned "no actions". The crawl loop uses this to tell a
  // broken crawl apart from a real dead-end.
  let llmErrors = 0;
  let lastLlmError: string | undefined;

  for (let i = 0; i < MAX_TIER2_ATTEMPTS; i++) {
    // Build context string from all prior attempts
    const context = attempts.length > 0
      ? attempts
          .map((a, idx) => `Attempt ${idx + 1}: [${a.actionSummary}] — no progress. ${a.reasoning}`)
          .join("\n") +
        "\nAll the above failed. Try a completely different approach."
      : undefined;

    // Fresh snapshot each call — the page may have subtly changed
    const freshSnapshot = await extractPageSnapshot(page);
    const t2Entry = transcript?.startEntry(2, iteration, page.url());

    const llmResult = await askLlm(
      claude,
      freshSnapshot,
      page.url(),
      failedActions,
      [...session.getVisitedUrls()],
      logger,
      context,
      t2Entry?.onRound,
      pageType,
    );
    t2Entry?.finish();

    if (llmResult.llmError) {
      llmErrors++;
      lastLlmError = llmResult.llmError;
    }

    if (llmResult.isTerminal) {
      return { isTerminal: true, madeProgress: false, attempts, llmErrors, lastLlmError };
    }

    if (llmResult.actions.length === 0) {
      // Loading/spinner pages: wait for auto-redirect instead of retrying immediately
      if (llmResult.pageType === "loading") {
        logger.info(`[iter ${iteration}] Tier 2 chain: loading page detected — waiting for auto-redirect`);
        try {
          await page.waitForURL((url) => url.toString() !== baselineUrl, { timeout: 10_000 });
          logger.info(`[iter ${iteration}] Tier 2 chain: loading page redirected → ${page.url()}`);
          await settlePage(page, { logger });
          return { madeProgress: true, isTerminal: false, attempts, llmErrors, lastLlmError };
        } catch {
          // URL didn't change — check if headings changed (SPA transition)
          const postWaitSnap = await extractPageSnapshot(page);
          if (isSignificantChange(baselineSnapshot, postWaitSnap, baselineUrl, page.url(), null, logger)) {
            return { madeProgress: true, isTerminal: false, attempts, llmErrors, lastLlmError };
          }
          // Still no change — continue retrying
        }
      }
      attempts.push({
        actionSummary: "(no actions returned)",
        reasoning: llmResult.reasoning,
      });
      continue;
    }

    // Execute the actions
    let anySuccess = false;

    for (const action of llmResult.actions) {
      const success = await executeAction(page, action, config, logger);
      if (success) {
        anySuccess = true;
      } else {
        failedActions.push(`${action.type}:${action.label}`);
        session.recordFailure(action.type, action.selector);
      }
    }

    if (!anySuccess) {
      const actionSummary = llmResult.actions
        .map((a) => `${a.type}:${a.label}${a.value ? `="${a.value}"` : ""}`)
        .join(", ");
      attempts.push({ actionSummary, reasoning: llmResult.reasoning });
      continue;
    }

    await settlePage(page, { logger });

    // SPA guard: if URL changed, wait briefly and verify it's stable
    // (some SPAs flash a transient URL during route transitions)
    if (page.url() !== baselineUrl) {
      await page.waitForTimeout(500);
    }

    const snapshotAfter = await extractPageSnapshot(page);
    const overlay = await detectOverlay(page);

    // Use strict progress check: URL change, overlay, or heading change.
    if (isSignificantChange(baselineSnapshot, snapshotAfter, baselineUrl, page.url(), overlay, logger)) {
      if (overlay) {
        logger.info(`[iter ${iteration}] Tier 2 chain: overlay detected: ${overlay.type}`);
      }
      await dismissPopups(page);
      return { madeProgress: true, isTerminal: false, attempts, llmErrors, lastLlmError };
    }

    // Fill+click retry: submit button may be disabled until React processes
    const hadFill = llmResult.actions.some((a) => a.type === "fill");
    const clickActions = llmResult.actions.filter((a) => a.type === "click");
    if (hadFill && clickActions.length > 0) {
      let retryWorked = false;
      for (let retry = 1; retry <= 3; retry++) {
        logger.info(`[iter ${iteration}] Tier 2 chain: retrying clicks after fill (attempt ${retry}/3)`);
        await page.waitForTimeout(1000);
        for (const ca of clickActions) {
          await executeAction(page, ca, config, logger);
        }
        await waitForSettle(page, config.waitAfterClick);
        const retrySnap = await extractPageSnapshot(page);
        const retryOverlay = await detectOverlay(page);
        if (isSignificantChange(baselineSnapshot, retrySnap, baselineUrl, page.url(), retryOverlay, logger)) {
          logger.info(`[iter ${iteration}] Tier 2 chain: click retry ${retry} succeeded`);
          if (retryOverlay) {
            logger.info(`[iter ${iteration}] Tier 2 chain: overlay on retry: ${retryOverlay.type}`);
          }
          await dismissPopups(page);
          retryWorked = true;
          break;
        }
      }
      if (retryWorked) {
        return { madeProgress: true, isTerminal: false, attempts, llmErrors, lastLlmError };
      }
    }

    // No progress — record attempt and continue chain
    const actionSummary = llmResult.actions
      .map((a) => `${a.type}:${a.label}${a.value ? `="${a.value}"` : ""}`)
      .join(", ");
    attempts.push({ actionSummary, reasoning: llmResult.reasoning });
    logger.info(
      `[iter ${iteration}] Tier 2 chain attempt ${attempts.length}: no progress — [${actionSummary}]`,
    );
  }

  return { madeProgress: false, isTerminal: false, attempts, llmErrors, lastLlmError };
}

// ─── Helpers ───

/**
 * Back-patch the page captured THIS iteration to a terminal when the LLM judge
 * or the PSP sensor concludes it's a payment surface. Payment SDKs (Stripe,
 * Primer, PayPal) routinely load a fraction of a second after the page is
 * screenshotted, so the record is written non-terminal and corrected here.
 * No-op unless a page was actually captured this iteration at `url`.
 */
function promoteCapturedTerminal(
  session: CrawlSession,
  url: string,
  captureResult: CaptureResult,
  pspSensor: PspSensor,
  logger: CrawlerLogger,
  iteration: number,
): void {
  if (!captureResult.captured) return;
  const reason = pspSensor.hasEvidence()
    ? `PSP payment surface: ${pspSensor.hosts().join(", ")}`
    : "Tier 2 LLM judged terminal";
  if (session.promoteLastPageToTerminal(url, reason)) {
    logger.info(`[iter ${iteration}] Promoted captured page to terminal (${reason})`);
  }
}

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
 * Collect alternate branches from the current page and push them onto the
 * exploration stack for later traversal, prioritized CONVERSION-FIRST and
 * REGION-AWARE (see scoreBranch): main-content CTAs rank above other main
 * links, which rank above header/footer/nav, which rank above login/signup;
 * noise (FAQ, blog, social) and non-navigational widgets (accordions) are
 * excluded. Header/footer CTAs are promoted to the main tier only when they
 * are a clear BUY-NOW CTA or repeat a main-content CTA.
 *
 * `everStacked` is a persistent set (lives for the entire crawl) that
 * prevents the same selector from being pushed more than once — fixing
 * the infinite loop where popped branches were re-pushed.
 */
function collectBranches(
  snapshot: PageSnapshot,
  currentUrl: string,
  startUrl: string,
  currentActions: readonly PlannedAction[],
  stack: BranchEntry[],
  everStacked: Set<string>,
  session: CrawlSession,
  logger: CrawlerLogger,
  funnelEntered: boolean,
  caps: { secondaryRemaining: number },
): void {
  const currentSelectors = new Set(currentActions.map((a) => a.selector));
  const currentUrlBase = stripHash(currentUrl);

  // Texts of main-content CTAs — used to promote header/footer CTAs that
  // repeat a main CTA into the main tier (the "repeated in main" exception).
  const norm = (s: string): string => s.trim().toLowerCase();
  const mainCtaTexts = new Set(
    snapshot.elements
      .filter(
        (el) =>
          (el.region === undefined || el.region === "main") &&
          scoreCta(el.text) > 0,
      )
      .map((el) => norm(el.text)),
  );

  // Score all clickable elements
  const candidates: BranchEntry[] = [];
  for (const el of snapshot.elements) {
    if (!el.text) continue;
    if (el.tag !== "button" && el.tag !== "a" && !el.href) continue;
    if (currentSelectors.has(el.selector)) continue;
    if (everStacked.has(el.selector)) continue;

    // Skip same-page hash links (e.g. #about, #contact on a single-page site)
    if (el.href && stripHash(el.href) === currentUrlBase && el.href.includes("#")) continue;

    // Skip off-origin links (an <a> whose href leaves the start site). A
    // button/element without href navigates in-page, so it stays on-origin.
    if (el.href && !isAllowedNavigation(el.href, startUrl)) continue;

    const score = scoreBranch({
      text: el.text,
      href: el.href,
      region: el.region,
      repeatedInMain:
        el.region !== undefined &&
        el.region !== "main" &&
        mainCtaTexts.has(norm(el.text)),
    });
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

  // Also add links (anchors) as branches. Links carry no region in the
  // snapshot and are navigational by nature → treated as SECONDARY by
  // default; a BUY-NOW link or one repeating a main CTA is still promoted.
  for (const link of snapshot.links) {
    if (session.hasVisitedUrl(link.href)) continue;
    if (everStacked.has(link.selector)) continue;
    // Skip same-page hash links
    if (stripHash(link.href) === currentUrlBase && link.href.includes("#")) continue;
    // Skip off-origin links
    if (!isAllowedNavigation(link.href, startUrl)) continue;
    const score = scoreBranch({
      text: link.text,
      href: link.href,
      region: "nav",
      repeatedInMain: mainCtaTexts.has(norm(link.text)),
    });
    if (score <= 0) continue;
    candidates.push({
      url: link.href,
      selector: link.selector,
      label: link.text,
      score,
    });
  }

  // Sort by score descending, then select within tier/budget rules:
  //  - PRIMARY (main-content CTAs) are always kept (the conversion path).
  //  - SECONDARY (everything else) only while the global cap has room, and
  //    NOT AT ALL once the funnel has been entered.
  //  - AUTH is deferred and also dropped once focused on the funnel.
  // Per-page total is bounded by PER_PAGE_BRANCH_CAP. "As few directions as
  // possible" — follow the CTA path, don't spider content/SEO links.
  candidates.sort((a, b) => b.score - a.score);
  const toAdd: BranchEntry[] = [];
  for (const c of candidates) {
    if (toAdd.length >= PER_PAGE_BRANCH_CAP) break;
    const tier = branchTier(c.score);
    if (tier === "primary") {
      toAdd.push(c);
      continue;
    }
    // Non-primary (secondary/auth): skip entirely once funnel-focused.
    if (funnelEntered) continue;
    if (tier === "secondary") {
      if (caps.secondaryRemaining <= 0) continue;
      caps.secondaryRemaining--;
    }
    toAdd.push(c);
  }

  if (toAdd.length > 0) {
    logger.info(
      `Pushed ${toAdd.length} branches: ${toAdd.map((b) => `"${b.label}" (${b.score})`).join(", ")}${funnelEntered ? " [funnel-focused: CTAs only]" : ` [secondary budget left: ${caps.secondaryRemaining}]`}`,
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
        await settlePage(page, { logger });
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
        await settlePage(page, { logger });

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
        await settlePage(page, { logger });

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
