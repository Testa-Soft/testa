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
import { z } from "zod";
import type { Page } from "playwright";
import type { ClaudeClient } from "../../../ai/claude-client.js";
import { ToolRegistry } from "../../../tools/tool-registry.js";
import { createPluginTool } from "../../../tools/plugin-adapter.js";
import { normalizeWebsiteUrl } from "../../../shared/url.js";
import { dismissPopups } from "../browser/page-utils.js";
import { capturePage } from "../crawler/capture-page.js";
import type { CrawlSession } from "../crawler/crawl-session.js";
import type { ScreenshotStore } from "../storage/screenshot-store.js";
import type { CrawlerLogger } from "../types.js";
import { selectCandidateLinks, type RawAnchor } from "./link-collection.js";
import { ECOMMERCE_MAP_SYSTEM_PROMPT } from "./prompt.js";

/** Per-navigation hard timeout. A slower wall reads as unreachable/protected. */
const GOTO_TIMEOUT_MS = 20_000;
/** Default tool-call round ceiling. Higher than the experiment's 30 — a few
 * storefronts (deep nav) needed more rounds to reach cart/checkout. */
const DEFAULT_MAX_ROUNDS = 40;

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
  return process.env["CRAWLER_ECOMMERCE_SUBAGENT"] === "true";
}

/** Trim a model-supplied label into a compact, stable page-type string. */
const cleanPageType = (reason: string): string =>
  (reason || "page").replace(/\s+/g, " ").trim().slice(0, 40) || "page";

export interface MapProgress {
  readonly visitedCount: number;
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
  return { visitedCount: visited.size, capturedTypes, stillSuggested };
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
  const startUrl = normalizeWebsiteUrl(rawStartUrl, "startUrl");
  const maxRounds = opts.maxRounds ?? DEFAULT_MAX_ROUNDS;
  const startedAt = Date.now();

  const overBudget = (): string | null => {
    if (opts.maxDurationMs !== undefined && Date.now() - startedAt > opts.maxDurationMs) {
      return "time budget reached";
    }
    if (session.hasReachedPageCap()) return "page budget reached";
    if (opts.enoughPages !== undefined && session.getPages().length >= opts.enoughPages) {
      return "enough pages captured";
    }
    return null;
  };

  // Memory: what we've navigated to and what page types we've captured.
  // Surfaced back to the model every round so it doesn't revisit, guess URLs,
  // or forget which target types remain.
  const visited = new Set<string>();
  const capturedLabels: string[] = [];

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
        t: document.title || "",
        b: (document.body?.innerText || "").slice(0, 800),
        interactive: document.querySelectorAll("a[href], button, input, select").length,
        // A real auth/register page carries email/password inputs; a pure
        // bot-challenge page does not (its checkbox lives in a CF iframe).
        hasAuthInput: !!document.querySelector(
          'input[type="password"], input[type="email"], input[name*="email" i]',
        ),
      }))
      .then(
        (d) => CHALLENGE_RE.test(d.t + " " + d.b) && d.interactive < 6 && !d.hasAuthInput,
      )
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
          ((el as HTMLElement).innerText ||
            el.getAttribute("aria-label") ||
            el.getAttribute("title") ||
            "").trim();
        const out: { text: string; href: string }[] = [];
        document.querySelectorAll("a[href]").forEach((a) => {
          out.push({ text: label(a), href: (a as HTMLAnchorElement).href });
        });
        document.querySelectorAll('button,[role="button"]').forEach((b) => {
          const h = b.getAttribute("data-href") || b.getAttribute("formaction");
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
          if (style.display === "none" || style.visibility === "hidden") return;
          const r = el.getBoundingClientRect();
          if (r.width < 1 || r.height < 1) return;
          const t = ((el as HTMLElement).innerText || el.getAttribute("aria-label") || "")
            .replace(/\s+/g, " ")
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
      name: "goto",
      description:
        "Navigate to a URL on the shop. Returns the page title and a list of same-origin links to choose from next.",
      inputSchema: z.object({ url: z.string() }),
      async execute({ url }) {
        const budget = overBudget();
        if (budget) return { ok: false, reason: `${budget} — call finish now` };
        try {
          await page.goto(url, { waitUntil: "domcontentloaded", timeout: GOTO_TIMEOUT_MS });
          await page.waitForTimeout(config.waitAfterClick);
          await dismissPopups(page).catch(() => {});
        } catch (e) {
          const reason = e instanceof Error ? e.message.split("\n")[0] : String(e);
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
        const title = await page.title().catch(() => "");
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
      name: "click",
      description:
        "Click a nav control by its visible text (a mega-menu toggle, tab, or button that has no direct URL). Use this when the page you need isn't in `links` but appears in `clickables` — e.g. a JS category menu. Returns the resulting page's links/clickables.",
      inputSchema: z.object({
        text: z.string().describe("exact-ish visible label of the control to click, from `clickables`"),
      }),
      async execute({ text }) {
        const budget = overBudget();
        if (budget) return { ok: false, reason: `${budget} — call finish now` };
        const before = page.url();
        try {
          // Prefer role-based matches, fall back to any element with the text.
          const target = page
            .getByRole("button", { name: text, exact: false })
            .or(page.getByRole("link", { name: text, exact: false }))
            .or(page.getByText(text, { exact: false }))
            .first();
          await target.click({ timeout: 5000 });
          await page.waitForTimeout(config.waitAfterClick);
          await dismissPopups(page).catch(() => {});
        } catch (e) {
          const reason = e instanceof Error ? e.message.split("\n")[0] : String(e);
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
          `[ecommerce] click "${text}" — ${navigated ? "navigated to " + page.url() : "in-place (menu/overlay)"} (${links.length} links)`,
        );
        return {
          ok: true,
          navigated,
          url: page.url(),
          title: await page.title().catch(() => ""),
          links,
          clickables,
          note: navigated
            ? "Navigated to a new URL."
            : "Stayed on the same URL — a menu/overlay likely opened; new links may now be available above.",
          progress: computeProgress(visited, capturedLabels, opts.expectedPageTypes),
        };
      },
    }),
  );

  tools.register(
    createPluginTool({
      name: "screenshot",
      description:
        "Capture a full-page screenshot of the current page as a distinct shop page type. Near-duplicate page states are de-duplicated automatically.",
      inputSchema: z.object({
        reason: z
          .string()
          .describe("short page-type label, e.g. 'home', 'category: shoes', 'product page', 'cart'"),
      }),
      async execute({ reason }) {
        const budget = overBudget();
        if (budget) return { saved: false, reason: `${budget} — call finish now` };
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
        if (res.capReached) return { saved: false, reason: "page budget reached — call finish now" };
        if (res.alreadyCaptured) {
          return {
            saved: false,
            duplicate: true,
            note: "Already captured — this page state is a duplicate.",
            progress: computeProgress(visited, capturedLabels, opts.expectedPageTypes),
          };
        }
        capturedLabels.push(reason);
        logger.info(`[ecommerce] captured #${res.pageSeq} "${reason}" @ ${res.url}`);
        return {
          saved: true,
          pageSeq: res.pageSeq,
          note: "New distinct page captured.",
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
      name: "finish",
      description: "End the mapping. Provide a one-paragraph summary of the shop's structure/essence.",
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
    const reason = e instanceof Error ? e.message.split("\n")[0] : String(e);
    logger.error(`[ecommerce] agent loop ended with error: ${reason}`);
  }

  const captured = session.getPages().length;
  logger.info(
    `[ecommerce] structure map complete: ${captured} pages${state.summary ? ` — ${state.summary.slice(0, 160)}` : " (no summary)"}`,
  );
}
