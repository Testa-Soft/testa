import type { Page } from 'playwright';
/**
 * Ecommerce structure-mapping subagent.
 *
 * A deliberately lean agent loop (3 tools: goto / screenshot / finish)
 * that captures one screenshot per distinct page TYPE of an online shop —
 * home, category, product, cart, checkout, and other distinct templates —
 * rather than exhaustively crawling the catalog.
 *
 * Why this is separate from the heuristic funnel loop: the funnel loop's
 * mission (invariant #10) is to find every path to payment/signup and walk
 * conversion funnels. Storefronts have a different shape and a different
 * analysis goal (map the structure). Benchmarks showed the funnel loop
 * mislabels storefront page types and maps them shallowly. Keeping this in
 * its own module means the funnel path is untouched and cannot regress —
 * the loop delegates here via a single guarded branch, gated OFF by default
 * (see `isEcommerceSubagentEnabled`).
 *
 * Integration: captures flow through the SHARED `capturePage` →
 * `CrawlSession` → `ScreenshotStore` pipeline, so de-duplication (keyed by
 * structural content hash, invariant #11), per-section screenshots, and the
 * downstream manifest/classification steps all work unchanged.
 *
 * LLM provider note: this loop uses Claude tool-use, which has NO Gemini
 * fallback (see R21 — only Tier-2 text decisions and classification scouts
 * do). On a dead Anthropic-direct key the caller MUST supply a Bedrock-routed
 * ClaudeClient, or this loop cannot run.
 */
import { z } from 'zod';
import type { ClaudeClient } from '../../../ai/claude-client.js';
import { normalizeWebsiteUrl } from '../../../shared/url.js';
import { createPluginTool } from '../../../tools/plugin-adapter.js';
import { ToolRegistry } from '../../../tools/tool-registry.js';
import { dismissPopups } from '../browser/page-utils.js';
import { capturePage } from '../crawler/capture-page.js';
import type { CrawlSession } from '../crawler/crawl-session.js';
import type { ScreenshotStore } from '../storage/screenshot-store.js';
import type { CrawlerLogger } from '../types.js';
import { type RawAnchor, selectCandidateLinks } from './link-collection.js';
import { ECOMMERCE_MAP_SYSTEM_PROMPT } from './prompt.js';

/** Per-navigation hard timeout. A slower wall reads as unreachable/protected. */
const GOTO_TIMEOUT_MS = 20_000;
/** Default tool-call round ceiling. Higher than the experiment's 30 — a few
 * storefronts (deep nav) needed more rounds to reach cart/checkout. */
const DEFAULT_MAX_ROUNDS = 40;
/** Cap on how many visited paths we echo back in `progress.visited`. */
const VISITED_LIST_CAP = 40;
/**
 * Per-type capture budget — a few of each repeating type is useful variety, but
 * we never want to spider a whole catalog. Enforced tool-side (prompt alone is
 * unreliable, per the empty-cart guardrail lesson). Types not listed here are
 * left to structural-hash dedup (home/cart/search/checkout are naturally
 * singular).
 */
const CAPTURE_BUDGET = {
  product: 5,
  category: 3,
} as const;

/** Classify a capture as a budgeted repeating type, or null (uncapped). */
function budgetedCaptureType(url: string, reason: string): keyof typeof CAPTURE_BUDGET | null {
  if (/\/products?\//i.test(url) || /\bproduct\b/i.test(reason)) return 'product';
  if (/\/collections?\//i.test(url) || /\b(categor|collection)/i.test(reason)) return 'category';
  return null;
}

export interface RunEcommerceCrawlOptions {
  readonly page: Page;
  readonly store: ScreenshotStore;
  readonly session: CrawlSession;
  readonly logger: CrawlerLogger;
  readonly config: {
    readonly waitAfterClick: number;
    readonly viewportWidth: number;
    readonly viewportHeight: number;
  };
  /** Claude client. MUST be Bedrock-routed on a dead Anthropic-direct key. */
  readonly claude: ClaudeClient;
  /** Wall-clock budget; when exceeded the tools tell the model to finish. */
  readonly maxDurationMs?: number;
  /** Stop capturing once the session holds this many pages. */
  readonly enoughPages?: number;
  /** Tool-call round ceiling. */
  readonly maxRounds?: number;
  /**
   * Optional soft guide of page types worth capturing for THIS site, derived
   * by an upstream analysis phase (site categorizer / sitemap analyzer). A
   * hint, not a mandate — omit for generic "capture whatever distinct types
   * exist" behavior.
   */
  readonly expectedPageTypes?: readonly string[];
}

/** Env kill-switch. OFF by default — the funnel loop path is unchanged
 * unless this is explicitly enabled. */
export function isEcommerceSubagentEnabled(): boolean {
  return process.env['CRAWLER_ECOMMERCE_SUBAGENT'] === 'true';
}

/** Trim a model-supplied label into a compact, stable page-type string. */
const cleanPageType = (reason: string): string =>
  (reason || 'page').replace(/\s+/g, ' ').trim().slice(0, 40) || 'page';

export interface MapProgress {
  readonly visitedCount: number;
  /**
   * Compact list of page paths already visited (goto'd or clicked into) — so
   * the model can avoid re-visiting when choosing what to open next. A NUMBER
   * alone (visitedCount) wasn't enough: the model kept re-hitting the same
   * category/product URLs because it had no crisp memory of where it had been.
   * Pathname-only for compactness, capped (see VISITED_LIST_CAP).
   */
  readonly visited: readonly string[];
  /** Distinct page-type labels captured so far (from the model's own labels). */
  readonly capturedTypes: readonly string[];
  /**
   * Suggested-but-not-yet-captured page types — populated ONLY from an
   * injected `expectedPageTypes` guide (e.g. from an upstream analysis phase).
   * With no guide this is empty: the mapper does NOT hunt a hardcoded list,
   * because page types are site-type-specific (a single-product page or a
   * content site has none of a shop's cart/checkout). A guide is a hint, not a
   * mandate — the mapper finishes when it stops finding new distinct pages.
   */
  readonly stillSuggested: readonly string[];
}

/**
 * Compute mapping progress from memory. `expectedPageTypes` is an optional
 * soft guide; matched against captured labels with a loose case-insensitive
 * substring test (labels are free-form, e.g. "category: shoes").
 */
export const computeProgress = (
  visited: ReadonlySet<string>,
  capturedLabels: readonly string[],
  expectedPageTypes?: readonly string[],
): MapProgress => {
  const capturedTypes = [...new Set(capturedLabels.map(cleanPageType))];
  const guide = expectedPageTypes ?? [];
  const stillSuggested = guide.filter(
    (t) => !capturedLabels.some((l) => l.toLowerCase().includes(t.toLowerCase())),
  );
  // Compact pathname list, most-recent last (Set preserves insertion order),
  // capped so a long crawl doesn't bloat every tool result.
  const toPath = (u: string): string => {
    try {
      return new URL(u).pathname || u;
    } catch {
      return u;
    }
  };
  const allPaths = [...new Set([...visited].map(toPath))];
  const visitedList =
    allPaths.length > VISITED_LIST_CAP ? allPaths.slice(-VISITED_LIST_CAP) : allPaths;
  return { visitedCount: visited.size, visited: visitedList, capturedTypes, stillSuggested };
};

/**
 * Run the ecommerce structure-mapping loop. Returns when the model calls
 * finish, exhausts its round budget, or the LLM path dies. Output is read
 * from `session.getPages()` by the caller (same contract as
 * `runHeuristicCrawl`).
 */
export async function runEcommerceCrawl(
  rawStartUrl: string,
  opts: RunEcommerceCrawlOptions,
): Promise<void> {
  const { page, store, session, logger, config, claude } = opts;
  const startUrl = normalizeWebsiteUrl(rawStartUrl, 'startUrl');
  const maxRounds = opts.maxRounds ?? DEFAULT_MAX_ROUNDS;
  const startedAt = Date.now();

  const overBudget = (): string | null => {
    if (opts.maxDurationMs !== undefined && Date.now() - startedAt > opts.maxDurationMs) {
      return 'time budget reached';
    }
    if (session.hasReachedPageCap()) return 'page budget reached';
    if (opts.enoughPages !== undefined && session.getPages().length >= opts.enoughPages) {
      return 'enough pages captured';
    }
    return null;
  };

  // Memory: what we've navigated to and what page types we've captured.
  // Surfaced back to the model every round so it doesn't revisit, guess URLs,
  // or forget which target types remain.
  const visited = new Set<string>();
  const capturedLabels: string[] = [];
  // Per-type capture counts, enforced against CAPTURE_BUDGET so we allow a few
  // products/categories but never spider the whole catalog.
  const captureCounts: Record<string, number> = {};

  // Bot-wall detection. Sites like pigu.lt load their home then serve a
  // Cloudflare "verify you are human" challenge on every subpage. Without
  // this guard the mapper screenshots the identical challenge page over and
  // over as fake "pages". Aligns with the anti-bot decision: detect the wall,
  // bail gracefully (out of scope), never capture it.
  const CHALLENGE_RE =
    /just a moment|verify you are human|are you a robot|ar j[uūu]s ne robotas|вы не робот|attention required|checking your browser|please enable (js|javascript) and cookies/i;
  const looksProtected = async (): Promise<boolean> =>
    page
      .evaluate(() => ({
        t: document.title || '',
        b: (document.body?.innerText || '').slice(0, 800),
        interactive: document.querySelectorAll('a[href], button, input, select').length,
        // A real auth/register page carries email/password inputs; a pure
        // bot-challenge page does not (its checkbox lives in a CF iframe).
        hasAuthInput: !!document.querySelector(
          'input[type="password"], input[type="email"], input[name*="email" i]',
        ),
      }))
      .then((d) => CHALLENGE_RE.test(d.t + ' ' + d.b) && d.interactive < 6 && !d.hasAuthInput)
      .catch(() => false);

  // Same-origin anchor candidates (URLs the model can `goto`).
  const collectLinks = async (): Promise<{ text: string; href: string }[]> => {
    const rawAnchors = await page
      .evaluate(() => {
        // Icon-only controls (cart/account/search in the header) have no
        // innerText — fall back to aria-label / title so they aren't dropped
        // as "empty text". This is how a header cart ICON (a[href="/cart"]
        // with just an SVG) becomes reachable (invariant #2: nav isn't just
        // text anchors). formematter.com's cart is exactly this.
        const label = (el: Element): string =>
          (
            (el as HTMLElement).innerText ||
            el.getAttribute('aria-label') ||
            el.getAttribute('title') ||
            ''
          ).trim();
        const out: { text: string; href: string }[] = [];
        document.querySelectorAll('a[href]').forEach((a) => {
          out.push({ text: label(a), href: (a as HTMLAnchorElement).href });
        });
        document.querySelectorAll('button,[role="button"]').forEach((b) => {
          const h = b.getAttribute('data-href') || b.getAttribute('formaction');
          if (h) out.push({ text: label(b), href: h });
        });
        return out;
      })
      .catch(() => [] as RawAnchor[]);
    return selectCandidateLinks(rawAnchors, page.url());
  };

  // Clickable nav controls with NO href — mega-menu toggles, buttons, tabs.
  // These drive JS navigation the `goto`-URL loop can't reach (invariant #2:
  // buttons are the majority of nav). Returned as short visible labels the
  // model can pass to the `click` tool. pigu.lt's category nav is exactly this.
  const collectClickables = async (): Promise<string[]> =>
    page
      .evaluate(() => {
        const seen = new Set<string>();
        const out: string[] = [];
        const els = document.querySelectorAll(
          'button,[role="button"],[aria-haspopup],summary,[role="tab"],nav [role="menuitem"]',
        );
        els.forEach((el) => {
          const style = window.getComputedStyle(el);
          if (style.display === 'none' || style.visibility === 'hidden') return;
          const r = el.getBoundingClientRect();
          if (r.width < 1 || r.height < 1) return;
          const t = ((el as HTMLElement).innerText || el.getAttribute('aria-label') || '')
            .replace(/\s+/g, ' ')
            .trim();
          if (!t || t.length > 40 || seen.has(t)) return;
          seen.add(t);
          out.push(t);
        });
        return out.slice(0, 20);
      })
      .catch(() => [] as string[]);

  const tools = new ToolRegistry();

  tools.register(
    createPluginTool({
      name: 'goto',
      description:
        'Navigate to a URL on the shop. Returns the page title and a list of same-origin links to choose from next.',
      inputSchema: z.object({ url: z.string() }),
      async execute({ url }) {
        const budget = overBudget();
        if (budget) return { ok: false, reason: `${budget} — call finish now` };
        try {
          await page.goto(url, { waitUntil: 'domcontentloaded', timeout: GOTO_TIMEOUT_MS });
          await page.waitForTimeout(config.waitAfterClick);
          await dismissPopups(page).catch(() => {});
        } catch (e) {
          const reason = e instanceof Error ? e.message.split('\n')[0] : String(e);
          logger.warning(`[ecommerce] goto unreachable: ${url} — ${reason}`);
          return { ok: false, reason: `unreachable/protected: ${reason}` };
        }
        if (await looksProtected()) {
          logger.warning(`[ecommerce] bot-wall (challenge page) at ${page.url()} — bailing`);
          return {
            ok: false,
            reason:
              "protected: bot-wall / 'verify you are human' challenge — do NOT screenshot or retry this; pick another link or finish",
          };
        }
        const title = await page.title().catch(() => '');
        const links = await collectLinks();
        const clickables = await collectClickables();
        visited.add(page.url());
        logger.info(
          `[ecommerce] goto ok: ${page.url()} (${links.length} links, ${clickables.length} clickables)`,
        );
        return {
          ok: true,
          title,
          url: page.url(),
          links,
          clickables,
          progress: computeProgress(visited, capturedLabels, opts.expectedPageTypes),
        };
      },
    }),
  );

  tools.register(
    createPluginTool({
      name: 'click',
      description:
        "Click a nav control by its visible text (a mega-menu toggle, tab, or button that has no direct URL). Use this when the page you need isn't in `links` but appears in `clickables` — e.g. a JS category menu. Returns the resulting page's links/clickables.",
      inputSchema: z.object({
        text: z
          .string()
          .describe('exact-ish visible label of the control to click, from `clickables`'),
      }),
      async execute({ text }) {
        const budget = overBudget();
        if (budget) return { ok: false, reason: `${budget} — call finish now` };
        const before = page.url();
        try {
          // Prefer role-based matches, fall back to any element with the text.
          const target = page
            .getByRole('button', { name: text, exact: false })
            .or(page.getByRole('link', { name: text, exact: false }))
            .or(page.getByText(text, { exact: false }))
            .first();
          await target.click({ timeout: 5000 });
          await page.waitForTimeout(config.waitAfterClick);
          await dismissPopups(page).catch(() => {});
        } catch (e) {
          const reason = e instanceof Error ? e.message.split('\n')[0] : String(e);
          logger.warning(`[ecommerce] click failed "${text}" — ${reason}`);
          return { ok: false, reason: `click failed: ${reason}` };
        }
        if (await looksProtected()) {
          logger.warning(`[ecommerce] bot-wall after click "${text}" at ${page.url()} — bailing`);
          return {
            ok: false,
            reason:
              "protected: bot-wall / 'verify you are human' challenge — do NOT screenshot or retry; pick another link or finish",
          };
        }
        const navigated = page.url() !== before;
        if (navigated) visited.add(page.url());
        const links = await collectLinks();
        const clickables = await collectClickables();
        logger.info(
          `[ecommerce] click "${text}" — ${navigated ? 'navigated to ' + page.url() : 'in-place (menu/overlay)'} (${links.length} links)`,
        );
        return {
          ok: true,
          navigated,
          url: page.url(),
          title: await page.title().catch(() => ''),
          links,
          clickables,
          note: navigated
            ? 'Navigated to a new URL.'
            : 'Stayed on the same URL — a menu/overlay likely opened; new links may now be available above.',
          progress: computeProgress(visited, capturedLabels, opts.expectedPageTypes),
        };
      },
    }),
  );

  tools.register(
    createPluginTool({
      name: 'add_to_cart',
      description:
        'On a product page, deterministically select a first variant (size/colour/scent) if required and click the add-to-cart button. Use this before viewing the cart so the cart shows a real product. Returns whether an item was added.',
      inputSchema: z.object({}),
      async execute() {
        const budget = overBudget();
        if (budget) return { added: false, reason: `${budget} — call finish now` };
        // 1. Select a first variant option so the add button isn't disabled.
        //    Structural, platform-agnostic: <select> variant pickers, and
        //    unchecked radio option groups (Shopify/most themes).
        await page
          .evaluate(() => {
            for (const sel of Array.from(document.querySelectorAll<HTMLSelectElement>('select'))) {
              const opts = Array.from(sel.options).filter((o) => !o.disabled && o.value);
              if (opts.length && sel.selectedIndex <= 0 && opts[0]) {
                sel.value = opts[0].value;
                sel.dispatchEvent(new Event('change', { bubbles: true }));
              }
            }
            const groups = new Map<string, HTMLInputElement[]>();
            for (const r of Array.from(
              document.querySelectorAll<HTMLInputElement>('input[type="radio"]'),
            )) {
              const g = groups.get(r.name) ?? [];
              g.push(r);
              groups.set(r.name, g);
            }
            for (const [, radios] of groups) {
              if (!radios.some((r) => r.checked) && radios[0]) radios[0].click();
            }
          })
          .catch(() => {});
        await page.waitForTimeout(400);
        // 2. Click the add-to-cart control — structural selectors first, then
        //    localized text, then a bare "add".
        const candidates = [
          'form[action*="/cart/add"] button[type="submit"]',
          'button[name="add"]',
          '[class*="add-to-cart" i]',
          '[class*="add-to-bag" i]',
          '[id*="AddToCart" i]',
        ];
        let clicked = false;
        for (const sel of candidates) {
          const el = page.locator(sel).first();
          if (
            await el
              .count()
              .then((n) => n > 0)
              .catch(() => false)
          ) {
            if (
              await el
                .click({ timeout: 4000 })
                .then(() => true)
                .catch(() => false)
            ) {
              clicked = true;
              break;
            }
          }
        }
        if (!clicked) {
          const byText = page
            .getByRole('button', { name: /add to (cart|bag|basket)/i })
            .or(page.getByRole('button', { name: /^\s*add\s*$/i }))
            .first();
          clicked = await byText
            .click({ timeout: 4000 })
            .then(() => true)
            .catch(() => false);
        }
        if (!clicked) return { added: false, reason: 'no add-to-cart control found/clickable' };
        await page.waitForTimeout(config.waitAfterClick);
        logger.info(`[ecommerce] add_to_cart clicked @ ${page.url()}`);
        return {
          added: true,
          note: 'Item added. Now goto the cart page to screenshot it populated.',
        };
      },
    }),
  );

  tools.register(
    createPluginTool({
      name: 'screenshot',
      description:
        'Capture a full-page screenshot of the current page as a distinct shop page type. Near-duplicate page states are de-duplicated automatically.',
      inputSchema: z.object({
        reason: z
          .string()
          .describe(
            "short page-type label, e.g. 'home', 'category: shoes', 'product page', 'cart'",
          ),
      }),
      async execute({ reason }) {
        const budget = overBudget();
        if (budget) return { saved: false, reason: `${budget} — call finish now` };
        // Per-type capture budget: allow a few products/categories, then decline
        // further captures of that type and steer to other page types or finish.
        const capType = budgetedCaptureType(page.url(), reason);
        if (capType && (captureCounts[capType] ?? 0) >= CAPTURE_BUDGET[capType]) {
          return {
            saved: false,
            reason: `already captured ${captureCounts[capType]} ${capType} pages (budget reached) — do not capture more of this type; move to a DIFFERENT page type or finish`,
            progress: computeProgress(visited, capturedLabels, opts.expectedPageTypes),
          };
        }
        // A populated cart (product + variant) is the richer artifact, but the
        // cart page is a distinct structural type worth capturing even when
        // empty — skipping it entirely (as we used to) loses an easy, valuable
        // page on shops where add-to-cart can't complete. So: detect an empty
        // cart, capture it anyway, and nudge the model to populate it if it
        // can. Dedup keeps both an empty and a later populated capture.
        const looksLikeCart =
          /\/cart\b/i.test(page.url()) || /\bcart\b|\bbasket\b|\bbag\b/i.test(reason);
        const emptyCart = looksLikeCart
          ? await page
              .evaluate(() =>
                /your (cart|bag|basket) is (currently )?empty|cart is empty/i.test(
                  document.body?.innerText || '',
                ),
              )
              .catch(() => false)
          : false;
        const res = await capturePage({
          page,
          store,
          session,
          logger,
          config: { viewportWidth: config.viewportWidth, viewportHeight: config.viewportHeight },
          pageType: cleanPageType(reason),
          isTerminal: false,
          reasoning: `ecommerce-map: ${reason}`,
        });
        if (res.capReached)
          return { saved: false, reason: 'page budget reached — call finish now' };
        if (res.alreadyCaptured) {
          return {
            saved: false,
            duplicate: true,
            note: 'Already captured — this page state is a duplicate.',
            progress: computeProgress(visited, capturedLabels, opts.expectedPageTypes),
          };
        }
        capturedLabels.push(reason);
        if (capType) captureCounts[capType] = (captureCounts[capType] ?? 0) + 1;
        logger.info(
          `[ecommerce] captured #${res.pageSeq} "${reason}"${emptyCart ? ' (EMPTY cart)' : ''} @ ${res.url}`,
        );
        return {
          saved: true,
          pageSeq: res.pageSeq,
          note: emptyCart
            ? 'Captured the cart page (currently EMPTY). For a richer capture, goto a product, call add_to_cart, then revisit the cart — but the cart page is now recorded either way, so do not get stuck retrying.'
            : 'New distinct page captured.',
          progress: computeProgress(visited, capturedLabels, opts.expectedPageTypes),
        };
      },
    }),
  );

  // Held on an object so the assignment inside the tool closure is visible
  // to the outer scope (a plain `let` would be control-flow-narrowed to its
  // initializer here, since closure assignments don't affect outer flow).
  const state: { summary: string | null } = { summary: null };
  tools.register(
    createPluginTool({
      name: 'finish',
      description:
        "End the mapping. Provide a one-paragraph summary of the shop's structure/essence.",
      inputSchema: z.object({ summary: z.string() }),
      async execute({ summary: s }) {
        state.summary = s;
        return { done: true };
      },
    }),
  );

  try {
    await claude.complete(
      `Map the shop at ${startUrl}. First goto ${startUrl}, then screenshot the home page, then explore its distinct page types.`,
      { system: ECOMMERCE_MAP_SYSTEM_PROMPT, tools, maxRounds, maxTokens: 1200 },
    );
  } catch (e) {
    // Degrade gracefully — the caller reads whatever pages were captured.
    const reason = e instanceof Error ? e.message.split('\n')[0] : String(e);
    logger.error(`[ecommerce] agent loop ended with error: ${reason}`);
  }

  // NOTE: legal/policy page pruning is applied POST-HOC at the shared crawl
  // readout (crawl-funnel-step + cro/orchestrator) via filterOutLegalPages, so
  // it covers every crawl mode uniformly — not here.
  const captured = session.getPages().length;
  logger.info(
    `[ecommerce] structure map complete: ${captured} pages${state.summary ? ` — ${state.summary.slice(0, 160)}` : ' (no summary)'}`,
  );
}
