import type { Page } from 'playwright';
import type { ClaudeClient } from '../../../ai/claude-client.js';
import { LlmUnavailableError } from '../../../core/errors.js';
import { normalizeWebsiteUrl } from '../../../shared/url.js';
import {
  dismissPopups,
  extractPageSnapshot,
  snapshotDiff,
  waitForSettle,
} from '../browser/page-utils.js';
import { isEcommerceSubagentEnabled, runEcommerceCrawl } from '../ecommerce/run-ecommerce-crawl.js';
import { detectMode, isLegacyModeForced } from '../mode/detect-mode.js';
import { getPolicyForMode } from '../mode/policy.js';
import type { Mode } from '../mode/types.js';
import type { LlmAction } from '../schemas.js';
import type { ScreenshotStore } from '../storage/screenshot-store.js';
import type { CrawlerLogger, PageSnapshot } from '../types.js';
import { type PlannedAction, getRecipe, scoreLink } from './action-recipes.js';
import { executeAdvanceAction, executeFillAction, preparePageForCrawling } from './actions.js';
import { type Tier2Attempt, escalateToAgent } from './agent-escalation.js';
import { type CaptureResult, capturePage } from './capture-page.js';
import type { CrawlSession } from './crawl-session.js';
import { detectOverlay } from './detect-overlay.js';
import { askLlm } from './llm-fallback.js';
import { classifyPage } from './page-classifier.js';
import { createPopupCaptureContext, maybeCapturePromoOverlay } from './popup-capture.js';
import { RecentStates, computeStateKey } from './state-memory.js';
import type { TranscriptCollector } from './transcript.js';
import { isAllowedNavigation } from './url-policy.js';

/** Max consecutive stuck iterations before popping branch or ending. */
const MAX_CONSECUTIVE_STUCK = 3;

/**
 * Max LLM re-consult attempts in a single Tier 2 chain.
 *
 * History: tried 8 to be more relentless on funnel pages, but it cost
 * bioma 5 pages (hit the wall-clock budget burning extra attempts on
 * stuck quiz questions). Each attempt is a 4-6s Sonnet call; on truly
 * stuck pages (Cloudflare loading, broken quiz interaction) more
 * attempts just burn budget without changing outcome. Held at 5 = the
 * point where relentlessness stops adding value.
 *
 * The right fix for stuck pages is better failure-mode detection, not
 * more retries — captured as a follow-up.
 */
const MAX_TIER2_ATTEMPTS = 5;

/**
 * Max agent loop escalations per crawl (each costs ~$0.05-0.20). Bumped
 * 3→5 in Phase 3 — funnels that fail at Tier 2 deserve more agent
 * escalations because the agent has full browser tools (run_script,
 * snapshot, etc.) the LLM-fallback doesn't.
 */
const MAX_AGENT_ESCALATIONS = 5;

/** Max iterations without capturing a new page before bailing. */
const MAX_ITERATIONS_WITHOUT_CAPTURE = 10;

/** Max times the same URL can be visited before we consider it a loop. */
const MAX_URL_VISITS = 3;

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
  /**
   * Explicit mode override (Phase 1: detected/forced mode is logged only,
   * does not change loop behavior). Resolution order at call site:
   *   1. CRAWLER_LEGACY_MODE=true  → forces "funnel"
   *   2. input.mode === "auto"     → run detector on page 1
   *   3. input.mode in {funnel,ecommerce,landing} → use as-is
   */
  readonly modeOverride?: Mode;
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
  rawStartUrl: string,
  opts: HeuristicCrawlOptions,
): Promise<void> {
  // Accept incomplete input (`example.com`, `www.example.com/quiz`) — the
  // rest of the loop, and every same-site check, works off the completed URL.
  const startUrl = normalizeWebsiteUrl(rawStartUrl, 'startUrl');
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
    enoughPages !== undefined ? Math.min(enoughPages, session.maxPages) : undefined;

  let iteration = 0;
  let consecutiveStuck = 0;
  let llmCallCount = 0;
  // Transport-level LLM failures across the whole crawl (unreachable provider),
  // NOT "no action found". If the crawl ends near-empty with these > 0, it was
  // broken by an LLM outage — surface it so the job queue can retry with backoff.
  let crawlLlmErrors = 0;
  let lastCrawlLlmError: string | undefined;
  let agentCallCount = 0;
  let lastCaptureIteration = 0;
  let stuckPopsInARow = 0;
  let quizRunLength = 0;
  const failedActions: string[] = [];

  // Same-recipe-at-same-URL detection: if we generate the exact same
  // recipe at the exact same URL twice in a row, we're stuck — skip
  // action execution and force Tier 3 escalation.
  let lastRecipeFingerprint = '';
  let lastRecipeUrl = '';
  let sameRecipeRepeatCount = 0;

  // Bounded state awareness: a rolling window of recent state identities.
  // Used to tell whether an action actually advanced the crawl (a genuinely
  // new state) vs. re-produced the same state (e.g. re-clicking a CTA that
  // reopens the same modal). The modal's own form is captured in the snapshot,
  // so a snapshot-derived key distinguishes "page" from "page + modal".
  const recent = new RecentStates();
  const stateKeyOf = (snap: PageSnapshot, pageUrl: string): string =>
    computeStateKey({
      url: pageUrl,
      labels: snap.elements.filter((e) => e.tag === 'button' || e.tag === 'a').map((e) => e.text),
      overlay: '',
      formFields: snap.forms.flatMap((f) =>
        f.fields.map((fd) => `${fd.tag}:${fd.type ?? ''}:${fd.name ?? ''}`),
      ),
    });

  // Branch exploration stack (depth-first)
  const branchStack: BranchEntry[] = [];
  // Persistent set: every selector ever pushed — prevents re-pushing popped branches
  const everStackedSelectors = new Set<string>();
  // URLs where we found terminal pages — skip immediately on revisit
  const terminalUrls = new Set<string>();
  // Per-URL visit counter — breaks cross-URL loops (e.g. checkout→payment→plan→checkout)
  // Only incremented when headings match the previous visit (real loop).
  // When headings differ (SPA quiz advancing), we see a different state — not a loop.
  const urlVisitCount = new Map<string, number>();
  const urlLastHeadings = new Map<string, string>();

  // Per-crawl popup capture context. Tracks overlay signatures so a
  // single popup that appears on multiple pages is captured at most once.
  const popupCtx = createPopupCaptureContext();

  // Navigate to start URL
  logger.info(`Navigating to ${startUrl}`);
  await page.goto(startUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 });
  await waitForSettle(page, config.waitAfterClick);
  await preparePageForCrawling(page);
  // Capture the landing-page popup (if any) BEFORE dismissing it — for
  // sites like noreo.lt the scratch-off promo is a real UX surface the
  // audit wants to see, not just noise to clear.
  await maybeCapturePromoOverlay({
    page,
    store,
    session,
    logger,
    config,
    ctx: popupCtx,
  });
  await dismissPopups(page);

  // ─── PHASE 1: site-mode detection (log only, no behavior change) ───
  // Resolution order:
  //   1. CRAWLER_LEGACY_MODE=true env → forces "funnel"
  //   2. opts.modeOverride present    → use as-is
  //   3. otherwise                    → run detector on page-1 snapshot
  // The resulting mode is logged but not yet consumed by the loop —
  // later phases will branch scoring/budgets/prompts on it.
  let resolvedMode: Mode;
  if (isLegacyModeForced()) {
    resolvedMode = 'funnel';
    logger.info(`Mode: funnel (forced by CRAWLER_LEGACY_MODE=true)`);
  } else if (opts.modeOverride) {
    resolvedMode = opts.modeOverride;
    logger.info(`Mode: ${resolvedMode} (explicit override)`);
  } else {
    const initialSnapshot = await extractPageSnapshot(page);
    const detection = await detectMode(page, startUrl, initialSnapshot);
    resolvedMode = detection.mode;
    logger.info(
      `Mode: ${detection.mode} (auto, ${detection.confidence} confidence) — ${detection.signals.join('; ')}`,
    );
  }
  // resolvedMode now feeds Phase 3 dials: branch scoring + branch cap.
  // Phase 3 still uses today's LLM prompt for Tier-2/3 (prompt split lands
  // in a follow-up commit). Funnel mode is the no-op baseline.

  // Ecommerce structure-mapping subagent (opt-in, default OFF). When enabled
  // and the site is an ecommerce storefront, delegate to a dedicated lean
  // agent loop that maps the shop's page-type structure, then return —
  // the funnel loop below never runs for these sites. Isolated on purpose so
  // this cannot regress funnel/landing behavior. See ecommerce/run-ecommerce-crawl.ts.
  if (resolvedMode === 'ecommerce' && isEcommerceSubagentEnabled()) {
    if (!claude) {
      logger.warning(
        'Ecommerce subagent enabled but no ClaudeClient provided — falling back to funnel loop',
      );
    } else {
      logger.info('Delegating to ecommerce structure-mapping subagent');
      await runEcommerceCrawl(startUrl, {
        page,
        store,
        session,
        logger,
        config,
        claude,
        maxDurationMs,
        enoughPages,
      });
      return;
    }
  }

  while (iteration < maxIterations) {
    iteration++;

    // Wall-clock budget — exit gracefully with whatever was captured.
    // Defends against slow funnels (disabled buttons, iframe traps,
    // multi-step third-party signups) by bounding total time.
    if (maxDurationMs !== undefined && Date.now() - loopStartedAt > maxDurationMs) {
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

    if (session.hasReachedPageCap()) {
      // ─── LAYER 2: BUDGET RECOVERY PRUNING ───
      // If page cap is hit but no terminals found, prune redundant quiz
      // pages to free budget for reaching checkout/payment pages.
      const stats = session.getStats();
      if (stats.terminalsFound === 0) {
        const quizCount = session
          .getPages()
          .filter((p) => p.pageType === 'quiz' && !p.isTerminal).length;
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
      if (!(await popAndNavigateBranch(page, branchStack, config, logger, terminalUrls))) {
        logger.info('No more branches — ending crawl');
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
      lastRecipeFingerprint = '';
      continue;
    }

    const url = page.url();
    logger.info(`[iter ${iteration}] URL: ${url}`);

    // ─── OFF-ORIGIN BACKPEDAL ───
    // If a click or JS redirect walked us off the site's origin — e.g. a
    // "Sign up with Google" CTA → accounts.google.com, or "Add to Chrome" →
    // chromewebstore.google.com — we've left the purchase/signup mainline.
    // Do NOT capture the third party's page: go back to the last on-origin
    // page; if that doesn't recover, pop a branch. Part 1 (collectBranches
    // origin filter) prevents most of these; this catches click/redirect
    // navigations that bypass branch filtering. Same-site + payment hosts
    // (isAllowedNavigation) are NOT treated as off-origin.
    if (!isAllowedNavigation(url, startUrl)) {
      logger.warning(
        `[iter ${iteration}] Off-origin deviation (${url}) — backpedaling to mainline`,
      );
      await page.goBack({ waitUntil: 'domcontentloaded', timeout: 15_000 }).catch(() => {});
      await waitForSettle(page, config.waitAfterClick);
      if (!isAllowedNavigation(page.url(), startUrl)) {
        if (!(await popAndNavigateBranch(page, branchStack, config, logger, terminalUrls))) {
          logger.info('No on-origin branches left after off-origin deviation — ending crawl');
          break;
        }
      }
      continue;
    }

    // ─── PROMO OVERLAY OPPORTUNISTIC CAPTURE ───
    // Capture mid-crawl popups (entered modal, promo overlay appearing
    // on N-second delay) BEFORE the regular page capture. Dedup-by-
    // signature ensures a persistent popup is captured once, not per
    // iteration. After capture the loop continues normally; the next
    // dismissPopups call clears the overlay before further interaction.
    await maybeCapturePromoOverlay({
      page,
      store,
      session,
      logger,
      config,
      ctx: popupCtx,
    });

    // ─── TERMINAL URL FAST-PATH ───
    // If we already found and captured a terminal at this URL, skip it.
    if (terminalUrls.has(url)) {
      logger.info(`[iter ${iteration}] Already captured terminal at this URL — popping branch`);
      if (!(await popAndNavigateBranch(page, branchStack, config, logger, terminalUrls))) {
        break;
      }
      consecutiveStuck = 0;
      continue;
    }

    // ─── SNAPSHOT ───
    // Taken before URL loop detection so we can compare headings
    // to distinguish SPA progress from real loops.
    //
    // Snapshot extraction can fail transiently when document.body is
    // null mid-navigation. A snapshot failure should not kill the
    // crawl — recover by waiting briefly and retrying once.
    let snapshot: PageSnapshot;
    try {
      snapshot = await extractPageSnapshot(page);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.warning(`[iter ${iteration}] Snapshot failed: ${msg} — waiting and retrying once`);
      await page.waitForTimeout(1500);
      try {
        snapshot = await extractPageSnapshot(page);
      } catch (retryErr) {
        const retryMsg = retryErr instanceof Error ? retryErr.message : String(retryErr);
        logger.warning(
          `[iter ${iteration}] Snapshot retry failed: ${retryMsg} — skipping iteration`,
        );
        consecutiveStuck++;
        if (consecutiveStuck >= MAX_CONSECUTIVE_STUCK) {
          if (!(await popAndNavigateBranch(page, branchStack, config, logger, terminalUrls))) break;
          consecutiveStuck = 0;
        }
        continue;
      }
    }

    // ─── CLOUDFLARE / BOT-CHALLENGE EARLY EXIT ───
    // Sites like noreo.lt and senukai.lt put Cloudflare in front of the
    // /checkouts/ URL. The page renders as "Just a moment..." with no
    // interactive elements — but the Tier 2 LLM doesn't recognize this
    // until it has burned 5-7 attempts. Each attempt = one Sonnet call,
    // costing 4-6s and ~$0.002. Short-circuit here: when we see the
    // unmistakable signature, wait once for auto-redirect; if still
    // blocked, mark the URL terminal-stalled and pop the branch.
    if (isCloudflareChallenge(snapshot) && !terminalUrls.has(url)) {
      logger.info(
        `[iter ${iteration}] Cloudflare challenge detected — waiting briefly for auto-redirect`,
      );
      await page.waitForTimeout(5000);
      // Re-snapshot can hit a transient null body during navigation —
      // catch + treat as "still blocked" so the loop doesn't crash.
      let after: PageSnapshot;
      try {
        after = await extractPageSnapshot(page);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        logger.warning(
          `[iter ${iteration}] Cloudflare re-snapshot failed: ${msg} — assuming still blocked`,
        );
        terminalUrls.add(url);
        if (!(await popAndNavigateBranch(page, branchStack, config, logger, terminalUrls))) {
          break;
        }
        consecutiveStuck = 0;
        continue;
      }
      if (isCloudflareChallenge(after)) {
        logger.info(
          `[iter ${iteration}] Cloudflare challenge persists — marking URL terminal-stalled`,
        );
        terminalUrls.add(url);
        if (!(await popAndNavigateBranch(page, branchStack, config, logger, terminalUrls))) {
          break;
        }
        consecutiveStuck = 0;
        continue;
      }
      logger.info(`[iter ${iteration}] Cloudflare cleared — proceeding`);
    }

    // ─── URL LOOP DETECTION ───
    // Break out if we keep revisiting the same URL with the SAME content.
    // SPA quizzes (makeheadway, etc.) reuse a single URL but change headings
    // on each step — those are genuine progress, not loops.
    const currentHeadings = snapshot.headings.join('|');
    const lastHeadings = urlLastHeadings.get(url);
    const isStaleRevisit = lastHeadings !== undefined && lastHeadings === currentHeadings;
    urlLastHeadings.set(url, currentHeadings);

    if (isStaleRevisit) {
      const visitCount = (urlVisitCount.get(url) ?? 0) + 1;
      urlVisitCount.set(url, visitCount);
      if (visitCount > MAX_URL_VISITS) {
        terminalUrls.add(url); // Prevent future visits via terminal fast-path + branch skip
        logger.info(
          `[iter ${iteration}] URL visited ${visitCount} times with same content — marking saturated`,
        );
        if (!(await popAndNavigateBranch(page, branchStack, config, logger, terminalUrls))) {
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
      `[iter ${iteration}] Classified: ${classification.pageType} (${(classification.confidence * 100).toFixed(0)}%)${classification.subType ? ` / ${classification.subType}` : ''} — ${classification.signals.join(', ')}`,
    );

    // Also detect payment overlays (Stripe iframes, etc.) — these are terminal
    const paymentOverlay = await detectOverlay(page);
    const isTerminal =
      classification.pageType === 'checkout' || paymentOverlay?.type === 'payment_iframe';

    // ─── LAYER 1: QUIZ THINNING ───
    // Track consecutive quiz pages. After a threshold, skip captures for
    // redundant quiz pages — the quiz still advances (actions execute below),
    // we just don't burn a page slot on every question.
    if (classification.pageType === 'quiz') {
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
      classification.pageType === 'quiz' &&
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
          pageType: isTerminal ? 'checkout' : classification.pageType,
          isTerminal,
          reasoning:
            isTerminal && paymentOverlay?.type === 'payment_iframe'
              ? `Payment iframe detected: ${paymentOverlay.text}`
              : `Heuristic: ${classification.signals.join(', ')}`,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        logger.warning(`[iter ${iteration}] Screenshot failed, skipping page: ${msg}`);
        consecutiveStuck++;
        continue;
      }
    }

    if (captureResult.capReached) {
      logger.info('Page cap reached during capture');
      break;
    }

    if (captureResult.captured) {
      lastCaptureIteration = iteration;
      recent.push(stateKeyOf(snapshot, url));
      logger.info(
        `[iter ${iteration}] Captured page ${captureResult.pageSeq}: ${captureResult.title}`,
      );
    }

    // ─── TERMINAL CHECK ───
    if (isTerminal) {
      terminalUrls.add(url);
      logger.info(
        `[iter ${iteration}] Terminal page found (${paymentOverlay?.type === 'payment_iframe' ? 'payment iframe' : 'checkout'})`,
      );
      // Try next branch
      if (!(await popAndNavigateBranch(page, branchStack, config, logger, terminalUrls))) {
        logger.info('No more branches to explore');
        break;
      }
      consecutiveStuck = 0;
      continue;
    }

    // ─── TIER 1: HEURISTIC RECIPE ───
    const actions: readonly PlannedAction[] = getRecipe(snapshot, classification, resolvedMode);

    if (actions.length > 0) {
      logger.info(
        `[iter ${iteration}] Recipe (${actions.length} actions): ${actions.map((a) => `${a.type}:${a.label}${a.value ? `="${a.value}"` : ''}`).join(', ')}`,
      );
    } else {
      // Debug: log form/element info to understand why no recipe was generated
      const formFieldCount = snapshot.forms.flatMap((f) => f.fields).length;
      const inputElements = snapshot.elements.filter((el) => el.tag === 'input').length;
      logger.info(
        `[iter ${iteration}] Empty recipe — forms: ${snapshot.forms.length} (${formFieldCount} fields), input elements: ${inputElements}, elements total: ${snapshot.elements.length}`,
      );
    }

    // ─── TIER 1 → TIER 2 ESCALATION ───
    let tier2Attempts: readonly Tier2Attempt[] = [];

    if (actions.length === 0 && claude) {
      // No heuristic recipe → run Tier 2 chain from scratch
      logger.info(`[iter ${iteration}] No heuristic recipe — running Tier 2 chain`);
      const t2 = await runTier2Chain({
        claude,
        page,
        snapshot,
        pageType: classification.pageType,
        mode: resolvedMode,
        priorAttempts: [],
        failedActions,
        session,
        logger,
        config,
        transcript: opts.transcript,
        iteration,
      });
      llmCallCount += t2.attempts.length;
      crawlLlmErrors += t2.llmErrors;
      if (t2.lastLlmError) lastCrawlLlmError = t2.lastLlmError;
      tier2Attempts = t2.attempts;

      // Premature-terminal guard (R-premature-terminal):
      // Tier 2 LLM occasionally declares the START page as terminal
      // after 2 failed click attempts (e.g. perfectbody.me/v2 Male/Female
      // buttons fired but the page didn't visibly change → LLM concluded
      // "static landing"). When we have fewer than 3 captured pages
      // this is almost always wrong — landing pages are the START of a
      // funnel, not its end. Fall through to Tier 3 so the agent gets
      // a chance to recover instead of accepting the bad verdict.
      const tooEarlyForTerminal = session.getPages().length < 3;
      if (t2.isTerminal && !tooEarlyForTerminal) {
        terminalUrls.add(page.url());
        logger.info(`[iter ${iteration}] Tier 2 chain says terminal — popping branch`);
        if (!(await popAndNavigateBranch(page, branchStack, config, logger, terminalUrls))) {
          break;
        }
        consecutiveStuck = 0;
        continue;
      }
      if (t2.isTerminal && tooEarlyForTerminal) {
        logger.info(
          `[iter ${iteration}] Tier 2 says terminal but only ${session.getPages().length} pages captured — likely false positive, escalating to Tier 3`,
        );
      }

      if (t2.madeProgress) {
        consecutiveStuck = 0;
        sameRecipeRepeatCount = 0;
        lastRecipeFingerprint = '';
        continue;
      }
      // Fall through to Tier 3
    } else if (actions.length > 0) {
      // ─── Push alternate branches to stack ───
      // Quiz pages in FUNNEL mode get skipped — quiz options are answers,
      // not branches, and pushing them produces noise. In ECOMMERCE/LANDING
      // modes we always collect branches because the page-classifier's
      // "quiz" hit is often a false positive on storefront / marketing
      // pages with option-button-like UI (e.g. tryholo.ai), and breadth
      // is the explicit policy for those modes.
      const skipBranches = resolvedMode === 'funnel' && classification.pageType === 'quiz';
      if (!skipBranches) {
        collectBranches(
          snapshot,
          url,
          actions,
          branchStack,
          everStackedSelectors,
          session,
          logger,
          resolvedMode,
          startUrl,
        );
      }

      // ─── SAME-RECIPE LOOP DETECTION ───
      const recipeFingerprint = actions
        .map((a) => `${a.type}:${a.label}:${a.value ?? ''}`)
        .join('|');

      if (
        url === lastRecipeUrl &&
        recipeFingerprint === lastRecipeFingerprint &&
        recipeFingerprint !== ''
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
          await waitForSettle(page, config.waitAfterClick);
          await preparePageForCrawling(page);

          const urlAfter = page.url();
          const snapshotAfter = await extractPageSnapshot(page);
          const overlay = await detectOverlay(page);

          // Progress = a genuinely NEW state, not merely "something looks
          // different". Re-clicking a CTA that reopens the same modal yields
          // the same stateKey → NOT progress, so the action doesn't reset the
          // stuck counter and the branch is allowed to die (freeing the loop
          // to try the other progression, e.g. filling the modal's form).
          const beforeKey = stateKeyOf(snapshotBefore, urlBefore);
          const afterKey = stateKeyOf(snapshotAfter, urlAfter);
          const advanced = afterKey !== beforeKey && recent.classify(afterKey) === 'advanced';

          if (advanced) {
            if (overlay) {
              logger.info(`[iter ${iteration}] Overlay detected: ${overlay.type}`);
            }
            recent.push(afterKey);
            await dismissPopups(page);
            consecutiveStuck = 0;
            continue; // Progress! Next iteration captures the new state
          }
          logger.info(
            `[iter ${iteration}] No new state after action (re-click/no-op) — not progress`,
          );

          // Fill+click with no page change: submit button may still be disabled
          const hadFill = actions.some((a) => a.type === 'fill');
          const clickActions = actions.filter((a) => a.type === 'click');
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
                  logger.info(
                    `[iter ${iteration}] Overlay detected on retry: ${retryOverlay.type}`,
                  );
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
            .map((a) => `${a.type}:${a.label}${a.value ? `="${a.value}"` : ''}`)
            .join(', ');
          logger.info(
            `[iter ${iteration}] Tier 1 actions produced no change — running Tier 2 chain`,
          );

          const t2 = await runTier2Chain({
            claude,
            page,
            snapshot,
            pageType: classification.pageType,
            mode: resolvedMode,
            priorAttempts: [{ actionSummary, reasoning: 'heuristic recipe' }],
            failedActions,
            session,
            logger,
            config,
            transcript: opts.transcript,
            iteration,
          });
          llmCallCount += t2.attempts.length;
          tier2Attempts = t2.attempts;

          // Same premature-terminal guard as above — see R-premature-terminal.
          const tooEarlyForTerminal2 = session.getPages().length < 3;
          if (t2.isTerminal && !tooEarlyForTerminal2) {
            terminalUrls.add(page.url());
            logger.info(`[iter ${iteration}] Tier 2 chain says terminal — popping branch`);
            if (!(await popAndNavigateBranch(page, branchStack, config, logger, terminalUrls))) {
              break;
            }
            consecutiveStuck = 0;
            continue;
          }
          if (t2.isTerminal && tooEarlyForTerminal2) {
            logger.info(
              `[iter ${iteration}] Tier 2 says terminal but only ${session.getPages().length} pages captured — likely false positive, escalating to Tier 3`,
            );
          }

          if (t2.madeProgress) {
            consecutiveStuck = 0;
            sameRecipeRepeatCount = 0;
            lastRecipeFingerprint = '';
            continue;
          }
        }
        // Fall through to Tier 3
      }
    }

    // ─── TIER 3: AGENT LOOP (when Tier 1+2 both failed) ───
    if (claude && agentCallCount < MAX_AGENT_ESCALATIONS) {
      logger.info(
        `[iter ${iteration}] Escalating to agent loop (Tier 3, call ${agentCallCount + 1}/${MAX_AGENT_ESCALATIONS})`,
      );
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
        mode: resolvedMode,
      });
      t3Entry?.finish();

      if (agentResult.madeProgress) {
        consecutiveStuck = 0;
        sameRecipeRepeatCount = 0;
        lastRecipeFingerprint = '';
        await dismissPopups(page);
        continue; // Resume heuristic loop from whatever state agent left
      }
    } else if (claude && agentCallCount >= MAX_AGENT_ESCALATIONS) {
      logger.info(
        `[iter ${iteration}] Agent escalation cap reached (${MAX_AGENT_ESCALATIONS}) — skipping Tier 3`,
      );
    }

    // ─── ALL TIERS FAILED ───
    consecutiveStuck++;
    logger.info(`[iter ${iteration}] All tiers failed (consecutiveStuck=${consecutiveStuck})`);

    if (consecutiveStuck >= MAX_CONSECUTIVE_STUCK) {
      logger.info(`${MAX_CONSECUTIVE_STUCK} consecutive stuck — popping branch or ending`);
    }

    if (!(await popAndNavigateBranch(page, branchStack, config, logger, terminalUrls))) {
      logger.info('No more branches — ending crawl');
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
    lastRecipeFingerprint = '';
  }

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
      ? 'llm_unavailable'
      : iteration >= maxIterations
        ? 'max_iterations'
        : terminalsFound > 0
          ? 'reached_terminal'
          : 'no_more_actions';

  // Always log where/why the crawl ended. Goes through the pino child, so it
  // carries the ambient analysis_id / url correlation from the audit run.
  logger.info(
    `Crawl ended: reason=${endReason} at iteration ${iteration}/${maxIterations}, ` +
      `lastUrl=${lastUrl}, pages=${pagesCaptured}, terminals=${terminalsFound}, ` +
      `llmCalls=${llmCallCount}, agentCalls=${agentCallCount}, llmErrors=${crawlLlmErrors}` +
      (lastCrawlLlmError ? `, lastLlmError="${lastCrawlLlmError}"` : ''),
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
        (lastCrawlLlmError ? ` — last error: ${lastCrawlLlmError}` : ''),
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

  const baseHeadings = baseline.headings.join('|');
  const currHeadings = current.headings.join('|');
  if (baseHeadings !== currHeadings) {
    logger?.info(`    progress: headings changed "${baseHeadings}" → "${currHeadings}"`);
    return true;
  }

  // R-spa-button-progress: SPA quiz steps often keep the same URL AND
  // the same heading (just a generic title like "Question 1/20"), but
  // the option buttons themselves are different per step. Detect that
  // by comparing button label sets. Tight thresholds to avoid
  // false-positives from selection-state changes ("Female" → "Female ✓"):
  //   - At least 3 brand-new labels
  //   - At least 2/3 of the current button labels are new
  // Without that, the page is likely the same with just toggled state.
  const buttonLabelSet = (s: PageSnapshot): Set<string> =>
    new Set(
      s.elements
        .filter((e) => e.tag === 'button' || e.tag === 'a')
        .map((e) => e.text.trim())
        .filter((t) => t.length > 0),
    );
  const baseButtons = buttonLabelSet(baseline);
  const currButtons = buttonLabelSet(current);
  if (baseButtons.size >= 3 && currButtons.size >= 3) {
    let newLabels = 0;
    for (const label of currButtons) {
      if (!baseButtons.has(label)) newLabels++;
    }
    const ratio = newLabels / currButtons.size;
    if (newLabels >= 3 && ratio >= 0.66) {
      logger?.info(
        `    progress: button labels changed (${newLabels}/${currButtons.size} new, ${(ratio * 100).toFixed(0)}%)`,
      );
      return true;
    }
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
  readonly mode: Mode;
  readonly priorAttempts: readonly Tier2Attempt[];
  readonly failedActions: string[];
  readonly session: CrawlSession;
  readonly logger: CrawlerLogger;
  readonly config: { readonly waitAfterClick: number };
  readonly transcript?: TranscriptCollector;
  readonly iteration: number;
}): Promise<Tier2ChainResult> {
  const {
    claude,
    page,
    pageType,
    mode,
    failedActions,
    session,
    logger,
    config,
    transcript,
    iteration,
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
    const context =
      attempts.length > 0
        ? attempts
            .map(
              (a, idx) => `Attempt ${idx + 1}: [${a.actionSummary}] — no progress. ${a.reasoning}`,
            )
            .join('\n') + '\nAll the above failed. Try a completely different approach.'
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
      mode,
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
      if (llmResult.pageType === 'loading') {
        logger.info(
          `[iter ${iteration}] Tier 2 chain: loading page detected — waiting for auto-redirect`,
        );
        try {
          await page.waitForURL((url) => url.toString() !== baselineUrl, { timeout: 15_000 });
          logger.info(`[iter ${iteration}] Tier 2 chain: loading page redirected → ${page.url()}`);
          await waitForSettle(page, config.waitAfterClick);
          await preparePageForCrawling(page);
          return { madeProgress: true, isTerminal: false, attempts, llmErrors, lastLlmError };
        } catch {
          // URL didn't change within the budget — an async loader can resolve
          // to an in-place (SPA) transition instead of a navigation. Poll the
          // DOM a few times for a state change (heading/overlay/form appearing)
          // rather than giving up after a single check.
          for (let poll = 0; poll < 4; poll++) {
            await page.waitForTimeout(2500);
            const postWaitSnap = await extractPageSnapshot(page);
            if (
              page.url() !== baselineUrl ||
              isSignificantChange(
                baselineSnapshot,
                postWaitSnap,
                baselineUrl,
                page.url(),
                null,
                logger,
              )
            ) {
              logger.info(
                `[iter ${iteration}] Tier 2 chain: loader resolved after ${(poll + 1) * 2.5}s`,
              );
              await waitForSettle(page, config.waitAfterClick);
              await preparePageForCrawling(page);
              return { madeProgress: true, isTerminal: false, attempts, llmErrors, lastLlmError };
            }
          }
          // Still no change after polling — fall through to retry.
        }
      }
      attempts.push({
        actionSummary: '(no actions returned)',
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
        .map((a) => `${a.type}:${a.label}${a.value ? `="${a.value}"` : ''}`)
        .join(', ');
      attempts.push({ actionSummary, reasoning: llmResult.reasoning });
      continue;
    }

    await waitForSettle(page, config.waitAfterClick);
    await preparePageForCrawling(page);

    // SPA guard: if URL changed, wait briefly and verify it's stable
    // (some SPAs flash a transient URL during route transitions)
    if (page.url() !== baselineUrl) {
      await page.waitForTimeout(500);
    }

    const snapshotAfter = await extractPageSnapshot(page);
    const overlay = await detectOverlay(page);

    // Use strict progress check: URL change, overlay, or heading change.
    if (
      isSignificantChange(baselineSnapshot, snapshotAfter, baselineUrl, page.url(), overlay, logger)
    ) {
      if (overlay) {
        logger.info(`[iter ${iteration}] Tier 2 chain: overlay detected: ${overlay.type}`);
      }
      await dismissPopups(page);
      return { madeProgress: true, isTerminal: false, attempts, llmErrors, lastLlmError };
    }

    // Fill+click retry: submit button may be disabled until React processes
    const hadFill = llmResult.actions.some((a) => a.type === 'fill');
    const clickActions = llmResult.actions.filter((a) => a.type === 'click');
    if (hadFill && clickActions.length > 0) {
      let retryWorked = false;
      for (let retry = 1; retry <= 3; retry++) {
        logger.info(
          `[iter ${iteration}] Tier 2 chain: retrying clicks after fill (attempt ${retry}/3)`,
        );
        await page.waitForTimeout(1000);
        for (const ca of clickActions) {
          await executeAction(page, ca, config, logger);
        }
        await waitForSettle(page, config.waitAfterClick);
        const retrySnap = await extractPageSnapshot(page);
        const retryOverlay = await detectOverlay(page);
        if (
          isSignificantChange(
            baselineSnapshot,
            retrySnap,
            baselineUrl,
            page.url(),
            retryOverlay,
            logger,
          )
        ) {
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

    // Auto-Next safety net: when the LLM returned a single option click
    // (no fill, no Next click) and no progress was made, look for a
    // visible Next/Continue/Submit button on the current page and try
    // clicking it. This catches the noom-style gender selection case
    // where the LLM picks an option expecting auto-advance but the
    // page actually requires both the option click AND a Next click.
    if (!hadFill && clickActions.length === 1 && isOptionLikeLabel(clickActions[0]!.label)) {
      const nextBtn = findNextButton(snapshotAfter);
      if (nextBtn !== null) {
        logger.info(
          `[iter ${iteration}] Tier 2 chain: auto-Next safety net — clicking "${nextBtn.text}" after option click`,
        );
        await executeAction(
          page,
          {
            type: 'click',
            selector: nextBtn.selector,
            label: nextBtn.text,
          },
          config,
          logger,
        );
        await waitForSettle(page, config.waitAfterClick);
        const finalSnap = await extractPageSnapshot(page);
        const finalOverlay = await detectOverlay(page);
        if (
          isSignificantChange(
            baselineSnapshot,
            finalSnap,
            baselineUrl,
            page.url(),
            finalOverlay,
            logger,
          )
        ) {
          logger.info(`[iter ${iteration}] Tier 2 chain: auto-Next succeeded`);
          await dismissPopups(page);
          return { madeProgress: true, isTerminal: false, attempts, llmErrors, lastLlmError };
        }
      }
    }

    // No progress — record attempt and continue chain
    const actionSummary = llmResult.actions
      .map((a) => `${a.type}:${a.label}${a.value ? `="${a.value}"` : ''}`)
      .join(', ');
    attempts.push({ actionSummary, reasoning: llmResult.reasoning });
    logger.info(
      `[iter ${iteration}] Tier 2 chain attempt ${attempts.length}: no progress — [${actionSummary}]`,
    );
  }

  return { madeProgress: false, isTerminal: false, attempts, llmErrors, lastLlmError };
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
  if (action.type === 'fill') {
    const llmAction: LlmAction = {
      kind: 'fill',
      selector: action.selector,
      label: action.label,
      value: action.value,
      fillType: action.fillType ?? 'text',
    };
    return executeFillAction(page, llmAction, logger);
  }

  // click
  const llmAction: LlmAction = {
    kind: 'advance',
    selector: action.selector,
    label: action.label,
    fillType: 'click',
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
    u.hash = '';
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
  mode: Mode,
  startUrl: string,
): void {
  const currentSelectors = new Set(currentActions.map((a) => a.selector));
  const currentUrlBase = stripHash(currentUrl);
  const policy = getPolicyForMode(mode);

  // Score all clickable elements
  const candidates: BranchEntry[] = [];
  for (const el of snapshot.elements) {
    if (!el.text) continue;
    if (el.tag !== 'button' && el.tag !== 'a' && !el.href) continue;
    if (currentSelectors.has(el.selector)) continue;
    if (everStacked.has(el.selector)) continue;

    // Skip same-page hash links (e.g. #about, #contact on a single-page site)
    if (el.href && stripHash(el.href) === currentUrlBase && el.href.includes('#')) continue;

    // Never queue an OFF-ORIGIN CTA as a branch. `snapshot.links` is already
    // same-origin filtered, but interactive CTAs (`snapshot.elements`) keep
    // their off-origin href — e.g. "Add to Chrome" → chromewebstore.google.com,
    // "Sign up with Google" → accounts.google.com. Following those walks the
    // crawler off the mainline into a third party's flow (ratepunk wandering).
    // Same-site + payment hosts (isAllowedNavigation) are still allowed.
    if (el.href && !isAllowedNavigation(el.href, startUrl)) continue;

    const score = scoreLink(el.text, el.href, mode);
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
    if (stripHash(link.href) === currentUrlBase && link.href.includes('#')) continue;
    // Defense-in-depth: snapshot.links is already same-origin filtered, but
    // guard against any off-origin href reaching the branch stack.
    if (!isAllowedNavigation(link.href, startUrl)) continue;
    const score = scoreLink(link.text, link.href, mode);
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
  const toAdd = candidates.slice(0, policy.branchCap);

  if (toAdd.length > 0) {
    logger.info(
      `Pushed ${toAdd.length} branches: ${toAdd.map((b) => `"${b.label}" (${b.score})`).join(', ')}`,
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
    logger.info(`Popping branch: "${branch.label}" at ${branch.url}`);

    try {
      const currentUrl = page.url();

      // If branch is at a different URL, navigate there first
      if (branch.url !== currentUrl && branch.url.startsWith('http')) {
        await page.goto(branch.url, {
          waitUntil: 'domcontentloaded',
          timeout: 30_000,
        });
        await waitForSettle(page, config.waitAfterClick);
        await preparePageForCrawling(page);
        await dismissPopups(page);
      }

      // Try clicking the branch element
      const action: LlmAction = {
        kind: 'advance',
        selector: branch.selector,
        label: branch.label,
        fillType: 'click',
      };
      const success = await executeAdvanceAction(page, action, config.waitAfterClick, logger);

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
      if (branch.url.startsWith('http') && branch.url !== currentUrl) {
        await page.goto(branch.url, {
          waitUntil: 'domcontentloaded',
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

/**
 * Detect a Cloudflare / generic bot-protection 'just a moment' page.
 * These pages have a distinctive title and essentially empty interactive
 * content. Anything matching is treated as a dead end after one wait
 * cycle so the crawler doesn't burn 5-7 LLM rounds on the same blocker.
 */
function isCloudflareChallenge(snapshot: PageSnapshot): boolean {
  const titleHit = /just a moment/i.test(snapshot.title);
  const bodyHit =
    /(connection needs to be verified|checking your browser|ddos protection by cloudflare)/i.test(
      snapshot.bodyText,
    );
  const hasNoInteraction =
    snapshot.elements.length === 0 && snapshot.forms.length === 0 && snapshot.links.length === 0;
  return (titleHit || bodyHit) && hasNoInteraction;
}

/**
 * Heuristic: does the LLM's action label look like an option selection
 * (gender, age, body type, etc.) rather than a navigation/CTA click?
 * Used by the auto-Next safety net to decide whether to look for a
 * follow-up Next button.
 */
function isOptionLikeLabel(label: string): boolean {
  const lower = label.toLowerCase();
  // Treat clear nav/CTA verbs as NOT option-like — they already advance.
  const NAV_RE =
    /\b(continue|next|submit|proceed|get\s*started|begin|start|buy|checkout|subscribe|sign\s*up|register|add\s*to\s*cart)\b/i;
  if (NAV_RE.test(lower)) return false;
  // Short labels with "select"/"choose"/"pick" or just an option label
  // are option-like. A long label that's nav-style is excluded above.
  return true;
}

/**
 * Find a visible Next/Continue/Submit button on the page snapshot.
 * Returns the element (selector + text) or null when nothing matches.
 */
function findNextButton(snapshot: PageSnapshot): { selector: string; text: string } | null {
  const NEXT_RE = /^\s*(continue|next|submit|proceed|tęsti|toliau|weiter|continuar|continuer)\s*$/i;
  for (const el of snapshot.elements) {
    if (el.tag !== 'button' && el.tag !== 'a') continue;
    if (!el.text) continue;
    if (NEXT_RE.test(el.text)) {
      return { selector: el.selector, text: el.text };
    }
  }
  return null;
}
