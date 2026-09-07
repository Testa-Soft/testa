/// <reference lib="dom" />
import crypto from "node:crypto";
import type { Page } from "playwright";
import type {
  CrawlActionTrail,
  PageSnapshot,
  SnapshotDiffResult,
} from "../types.js";
import { normalizeWebsiteUrl } from "../../../shared/url.js";

// ─── Constants ───

const POPUP_CLOSE_SELECTORS: readonly string[] = [
  // Generic ARIA / class patterns
  '[aria-label="close" i]',
  '[aria-label="Close"]',
  '[aria-label*="dismiss" i]',
  '[aria-label*="no thanks" i]',
  "button.close",
  "#close",
  '[class*="dismiss"]',
  '[class*="close-button"]',
  '[class*="closeButton"]',
  '[class*="cookie"] button',
  '[class*="banner"] button',
  '[class*="consent"] button',
  '[id*="cookie"] button',
  '[id*="consent"] button',
  'button[id*="accept"]',
  'button[id*="reject"]',
  '[class*="modal"] [class*="close"]',
  '[class*="overlay"] [class*="close"]',
  '[class*="privacy"] button',
  // Vendor-specific patterns for popup builders common on Shopify and
  // ecommerce sites. Each vendor uses idiosyncratic class/id naming;
  // these patterns cover the dismiss elements without affecting the rest
  // of the page. See R-popup-expansion regression entry when added.
  '[data-testid="modalCloseBtn"]',         // Klaviyo modal forms
  '[class*="klaviyo"] [aria-label*="close" i]',
  ".klaviyo-form .needsclick.kl-private-reset-css-Xuajs1",
  "#privy-x",                              // Privy: dedicated close id
  ".privy-bar-close",                      // Privy bar
  '[class*="privy"] [class*="close"]',
  '[id*="om-close"]',                      // OptiMonk
  '[class*="om-close"]',
  '[class*="om-element-close"]',
  '[id*="wisepops"] [class*="close"]',     // WisePops
  '[id^="ju_"][id*="close"]',              // Justuno
  '[class*="ju-close"]',
  '[class*="attn-no-thanks"]',             // Attentive
  '[class*="attn-close"]',
  '[class*="sumo-"][class*="close"]',      // Sumo
  '[class*="newsletter-popup"] [class*="close"]',
  '[class*="promo-modal"] [class*="close"]',
  '[class*="discount-popup"] [class*="close"]',
  // Last-resort: an icon-only ✕ / × button with no other tell. Match by
  // visible text via Playwright's :text-is filter at click time below.
];

const ACCEPT_LABELS: readonly string[] = [
  "Accept All",
  "Accept all",
  "Accept Cookies",
  "Accept cookies",
  "Accept",
  "Allow All",
  "Allow all",
  "I Accept",
  "OK",
  "Got it",
  "Agree",
  "Reject All",
  "Reject all",
  "Reject",
  // Non-English cookie consent labels
  "Sutinku",        // LT: I agree
  "SUTINKU",
  "Priimti",        // LT: Accept
  "Akzeptieren",    // DE: Accept
  "Alle akzeptieren", // DE: Accept all
  "Accepter",       // FR: Accept
  "Tout accepter",  // FR: Accept all
  "Aceptar",        // ES: Accept
  "Aceptar todo",   // ES: Accept all
  "Accetta",        // IT: Accept
  "Accetta tutti",  // IT: Accept all
  "Aceitar",        // PT: Accept
  "Zaakceptuj",     // PL: Accept
  "Souhlasím",      // CZ: I agree
  "Elfogadom",      // HU: I accept
  // Promo/lead-capture popup dismiss labels (Klaviyo/Privy/etc.).
  // Order matters only inasmuch as we stop at the first visible match;
  // these go after cookie labels so cookie banners win when present.
  "No thanks",
  "No, thanks",
  "No Thanks",
  "Maybe later",
  "Maybe Later",
  "Not now",
  "Not Now",
  "Skip",
  "Skip this",
  "Close",
  "Dismiss",
  "I'll pass",
  "Continue shopping",
  "Continue without",
  "×",
  "✕",
  "X",
];

// ─── URL Validation ───

/**
 * Returns the hostname of a start URL, accepting incomplete input
 * (`example.com`). Normalization itself lives in `shared/url.ts` — this stays
 * a single source of truth rather than a second URL parser.
 */
export function validateStartUrl(startUrl: string): string {
  return new URL(normalizeWebsiteUrl(startUrl, "startUrl")).hostname;
}

// ─── Popup Dismissal ───

export async function dismissPopups(page: Page): Promise<void> {
  // Strategy 1: Click visible accept/reject/close buttons by text
  for (const label of ACCEPT_LABELS) {
    try {
      const btn = page.getByRole("button", { name: label, exact: true }).first();
      if (await btn.isVisible({ timeout: 300 })) {
        await btn.click({ timeout: 1000 });
        await page.waitForTimeout(500);
        break;
      }
    } catch {
      // not found
    }
  }

  // Strategy 2: Click common close button selectors
  for (const selector of POPUP_CLOSE_SELECTORS) {
    try {
      const el = page.locator(selector).first();
      if (await el.isVisible({ timeout: 300 })) {
        await el.click({ timeout: 1000 });
        await page.waitForTimeout(300);
      }
    } catch {
      // popup element not present or not clickable
    }
  }

  // Strategy 3: Force-remove [role="dialog"] / dialog[open] that contain
  // cookie/consent/privacy text. Language-agnostic: matches the DOM
  // attribute + text content regardless of language.
  await page
    .evaluate(() => {
      const COOKIE_TEXT_RE =
        /cookie|consent|slapuk|privacy|gdpr|datenschutz|privacidad|confidentialit/i;
      const dialogs = document.querySelectorAll(
        'dialog[open], [role="dialog"], [aria-modal="true"]',
      );
      for (const d of dialogs) {
        const text = (d as HTMLElement).innerText || "";
        if (COOKIE_TEXT_RE.test(text)) {
          d.remove();
        }
      }
    })
    .catch(() => {});
  await page.waitForTimeout(300);

  // Strategy 4: Press Escape to dismiss modal dialogs
  await page.keyboard.press("Escape").catch(() => {});
  await page.waitForTimeout(300);

  // Strategy 5: Force-remove known overlay containers
  await page
    .evaluate(() => {
      const overlaySelectors = [
        // Cookie/consent banners (existing)
        "#onetrust-consent-sdk",
        "#onetrust-banner-sdk",
        "#CybotCookiebotDialog",
        '[class*="cookie-consent"]',
        '[class*="cookie-banner"]',
        '[id*="gdpr"]',
        ".cc-window",
        '[class*="modal"][class*="login"]',
        '[class*="modal"][class*="auth"]',
        '[class*="modal"][class*="register"]',
        // Promo/lead-capture popup containers (Phase 2 expansion).
        // Removing the container kills the overlay entirely so subsequent
        // clicks reach the underlying page. Keep this list narrow to
        // vendor markers and explicit promo classes — generic patterns
        // like `[class*="popup"]` would risk killing cart-drawer popups.
        '[class*="klaviyo-form"]',
        '[id*="klaviyo"]',
        '[id*="privy-"]',
        '[class*="privy-"]',
        '[id*="om-"]',
        '[class*="om-element-wrapper"]',
        '[id*="wisepops"]',
        '[id*="wp_"]',
        '[id^="ju_"]',
        '[class*="ju_modal"]',
        '[class*="attn-"]',
        '[class*="sumo-"][class*="modal"]',
        '[class*="newsletter-popup"]',
        '[class*="promo-modal"]',
        '[class*="discount-popup"]',
        '[class*="scratch-card"]',
        '[class*="spin-wheel"]',
        '[class*="spinwheel"]',
        // Marketing-popup vendor IFRAMES. These render the promo/email
        // interstitial inside a (usually cross-origin) iframe, so the
        // text/close-button strategies above can't reach the button —
        // removing the iframe element kills the overlay. Scoped to KNOWN
        // popup vendors by id/src ONLY; NEVER a generic `iframe` rule, which
        // would nuke checkout / payment (PSP) / embedded-content iframes.
        "#attentive_creative",
        'iframe[id*="attentive" i]',
        'iframe[src*="attn.tv"]',
        'iframe[src*="klaviyo"]',
        'iframe[src*="privy"]',
        'iframe[src*="justuno"]',
        'iframe[src*="wisepops"]',
        'iframe[src*="optimonk"]',
        'iframe[src*="mailmunch"]',
        'iframe[src*="sumo.com"]',
      ];
      for (const sel of overlaySelectors) {
        document.querySelectorAll(sel).forEach((el) => el.remove());
      }

      document
        .querySelectorAll('[class*="overlay"], [class*="backdrop"]')
        .forEach((el) => {
          const style = window.getComputedStyle(el as Element);
          if (
            (style.position === "fixed" || style.position === "absolute") &&
            parseInt(style.zIndex || "0", 10) > 100
          ) {
            el.remove();
          }
        });
    })
    .catch(() => {});

  // Strategy 6: Restore body scroll. Full-screen interstitials (esp. iframe
  // ones like Attentive) lock <body>/<html> overflow to trap the user. If a
  // lock survives the container removal above, the scroll-through in
  // prepareForScreenshot can't fire scroll-triggered lazy-load and the page
  // captures blank below the fold. Reset the common lock mechanisms.
  // Only undo the actual scroll-lock (overflow) + well-known scroll-lock
  // classes. Do NOT touch position/height/top or strip generic layout classes
  // like "fixed" — that broke a quiz funnel's layout so its Next button became
  // unclickable (bioma 25→2 pages regression; caught by the regression gate).
  await page
    .evaluate(() => {
      for (const el of [document.documentElement, document.body]) {
        if (!el) continue;
        const s = (el as HTMLElement).style;
        if (s.overflow === "hidden") s.overflow = "";
        if (s.overflowY === "hidden") s.overflowY = "";
        (el as HTMLElement).classList.remove(
          "no-scroll",
          "noscroll",
          "modal-open",
          "overflow-hidden",
          "scroll-lock",
          "scroll-locked",
        );
      }
    })
    .catch(() => {});
}

// ─── Page Snapshot Extraction (for LLM) ───

export async function extractPageSnapshot(page: Page): Promise<PageSnapshot> {
  const evaluateSnapshot = (): Promise<PageSnapshot> =>
    page.evaluate(() => {
    const MAX = 40;

    const getVisibleText = (el: Element): string => {
      const e = el as HTMLElement;
      return (e.innerText || e.textContent || "").trim();
    };

    const buildSelector = (el: Element): string => {
      const htmlEl = el as HTMLElement;
      // SVG elements expose `.id` as an SVGAnimatedString, not a string —
      // calling `.replace()` on that throws. Read via the attribute and
      // coerce defensively so both HTML and SVG flow through the same
      // selector logic. (Was the noreo.lt crawl-blocker before this fix.)
      const rawId = htmlEl.getAttribute("id");
      const idStr = typeof rawId === "string" ? rawId : "";
      if (idStr) {
        // Simple IDs: use fast #id form
        if (/^[a-zA-Z_-][a-zA-Z0-9_-]*$/.test(idStr)) {
          return `#${idStr}`;
        }
        // IDs with special chars (spaces, ?, %, etc.): use attribute selector
        // to avoid CSS ident escaping that downstream Node.js code can't parse
        return `[id="${idStr.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"]`;
      }

      const dataTestId =
        htmlEl.getAttribute("data-testid") ||
        htmlEl.getAttribute("data-test");
      if (dataTestId)
        return `[data-testid="${CSS.escape(dataTestId)}"]`;

      if (htmlEl.tagName === "A" && htmlEl.getAttribute("href")) {
        const href = htmlEl.getAttribute("href");
        if (
          href &&
          !href.startsWith("mailto:") &&
          !href.startsWith("tel:") &&
          href !== "#"
        ) {
          const selector = `a[href="${CSS.escape(href)}"]`;
          if (document.querySelectorAll(selector).length === 1) return selector;
        }
      }

      const parts: string[] = [];
      let current: Element | null = htmlEl;
      while (current && current !== document.body && parts.length < 8) {
        const parent: Element | null = current.parentElement;
        if (!parent) break;
        const tag = current.tagName.toLowerCase();
        const siblings = Array.from(parent.children).filter(
          (c: Element) => c.tagName.toLowerCase() === tag,
        );
        const idx = siblings.indexOf(current) + 1;
        parts.unshift(
          siblings.length > 1 ? `${tag}:nth-of-type(${idx})` : tag,
        );

        const candidate = parts.join(" > ");
        if (
          parts.length >= 3 &&
          document.querySelectorAll(candidate).length === 1
        ) {
          return candidate;
        }

        current = parent;
      }
      return parts.join(" > ");
    };

    const isAboveFold = (el: Element): boolean => {
      const rect = el.getBoundingClientRect();
      return rect.top < window.innerHeight;
    };

    const isVisible = (node: Element): boolean => {
      const style = window.getComputedStyle(node);
      if (
        style.display === "none" ||
        style.visibility === "hidden" ||
        style.opacity === "0"
      ) {
        return false;
      }
      const rect = node.getBoundingClientRect();
      return rect.width > 0 || rect.height > 0;
    };

    const title = document.title || "";
    const headings = Array.from(
      document.querySelectorAll("h1, h2, h3, h4, h5, h6"),
    )
      .map((h) => getVisibleText(h))
      .filter(Boolean)
      .slice(0, 10);

    // document.body can be transiently null during page navigation
    // (e.g. immediately after a click that triggers a hard reload).
    // Guard defensively — the snapshot is best-effort.
    const bodyText = (document.body?.innerText || "").slice(0, 800);

    const interactiveSelectors = [
      "button",
      "a[href]",
      "input",
      "select",
      "textarea",
      "label",
      '[role="button"]',
      '[role="checkbox"]',
      '[role="radio"]',
      '[role="option"]',
      '[class*="btn"]',
      '[class*="option"]',
      '[class*="choice"]',
      '[class*="chip"]',
      '[class*="pill"]',
      '[class*="tag"]',
      '[class*="toggle"]',
      "[onclick]",
    ];

    const seen = new Set<Element>();
    interface RawCandidate {
      tag: string;
      type: string | null;
      text: string;
      href: string | null;
      name: string | null;
      placeholder: string | null;
      required: boolean;
      selector: string;
      aboveFold: boolean;
      _priority: number;
    }
    const candidates: RawCandidate[] = [];

    const addCandidate = (node: Element) => {
      if (seen.has(node)) return;
      seen.add(node);
      if (!isVisible(node)) return;
      if (node.getAttribute("aria-hidden") === "true") return;

      const tag = node.tagName.toLowerCase();
      const text = getVisibleText(node);
      const href = node.getAttribute("href");
      const type = node.getAttribute("type");
      const name = node.getAttribute("name");
      const placeholder = node.getAttribute("placeholder");
      const required = node.hasAttribute("required");

      if (
        !text &&
        !placeholder &&
        !name &&
        tag !== "input" &&
        tag !== "select" &&
        tag !== "textarea"
      ) {
        return;
      }

      const aboveFold = isAboveFold(node);
      // CTA/navigation buttons get top priority so they're never cut by MAX
      const isCTA =
        /^(continue|next|submit|proceed|buy\s*now|add\s*to\s*cart|subscribe|sign\s*up|get\s*started|check\s*out|complete|finish|select\s*all)$/i.test(
          text.trim(),
        );
      candidates.push({
        tag,
        type,
        text: text.slice(0, 100),
        href,
        name,
        placeholder,
        required,
        selector: buildSelector(node),
        aboveFold,
        _priority: (isCTA ? -2000 : 0) + (aboveFold ? 0 : 1000) + (text ? 0 : 500),
      });
    };

    for (const sel of interactiveSelectors) {
      const nodes = document.querySelectorAll(sel);
      for (const node of nodes) {
        addCandidate(node);
      }
    }

    // Guard for transiently-null body (page navigation in progress).
    const allElements = document.body?.querySelectorAll("*") ?? [];
    for (const node of allElements) {
      if (seen.has(node)) continue;
      const style = window.getComputedStyle(node);
      if (style.cursor !== "pointer") continue;
      if (!isVisible(node)) continue;
      if (!isAboveFold(node)) continue;
      const rect = node.getBoundingClientRect();
      if (rect.height > 150 || rect.width > 350) continue;
      const text = getVisibleText(node);
      if (!text || text.length > 100) continue;
      let parentCaptured = false;
      let parent: Element | null = node.parentElement;
      while (parent) {
        if (seen.has(parent)) {
          parentCaptured = true;
          break;
        }
        parent = parent.parentElement;
      }
      if (parentCaptured) continue;
      addCandidate(node);
    }

    candidates.sort((a, b) => a._priority - b._priority);
    const elements = candidates
      .slice(0, MAX)
      .map(({ _priority, ...el }) => {
        void _priority;
        return el;
      });

    const forms = Array.from(document.querySelectorAll("form"))
      .slice(0, 5)
      .map((form) => {
        const formFields = Array.from(
          form.querySelectorAll("input, select, textarea"),
        )
          .filter((field) => field.getAttribute("aria-hidden") !== "true")
          .slice(0, 10)
          .map((field) => ({
            tag: field.tagName.toLowerCase(),
            type: field.getAttribute("type"),
            name: field.getAttribute("name"),
            placeholder: field.getAttribute("placeholder"),
            required: field.hasAttribute("required"),
            selector: buildSelector(field),
          }));
        const submitBtn = form.querySelector(
          'button[type="submit"], input[type="submit"], button:not([type])',
        );
        return {
          selector: buildSelector(form),
          fields: formFields,
          submitSelector: submitBtn ? buildSelector(submitBtn) : null,
        };
      });

    // ─── Link extraction ───
    // Canonical logic (with tests) lives in `extract-links.ts`. This
    // block mirrors that implementation because Playwright's
    // `page.evaluate` cannot reach out to imported module functions
    // across the page-context boundary. Keep the two in sync when
    // either changes.
    const MAX_LINKS = 60;
    const currentOrigin = window.location.origin;
    const currentHref = window.location.href;
    const currentPath = window.location.pathname;
    const seenHrefs = new Set<string>();
    interface RawLink {
      href: string;
      text: string;
      selector: string;
      aboveFold: boolean;
    }
    const links: RawLink[] = [];

    let totalAnchors = 0;
    let sameOriginCount = 0;
    let visibleCount = 0;
    let capHit = false;

    const allAnchors = document.querySelectorAll("a[href]");
    for (const a of allAnchors) {
      totalAnchors++;

      const rawHref = (a as HTMLAnchorElement).getAttribute("href") || "";
      if (
        rawHref.startsWith("mailto:") ||
        rawHref.startsWith("tel:") ||
        rawHref.startsWith("javascript:")
      ) {
        continue;
      }

      let resolved: string;
      try {
        resolved = new URL((a as HTMLAnchorElement).href, currentHref).href;
      } catch {
        continue;
      }

      if (!resolved.startsWith(currentOrigin)) continue;
      if (resolved === currentHref) continue;

      let pathname: string;
      try {
        pathname = new URL(resolved).pathname;
      } catch {
        continue;
      }
      if (pathname === "/" && currentPath === "/") continue;

      sameOriginCount++;
      // Diagnostic-only: count how many same-origin anchors would have
      // been visible pre-refactor, without using visibility as a filter.
      if (isVisible(a)) visibleCount++;

      if (links.length >= MAX_LINKS) {
        capHit = true;
        continue;
      }

      if (seenHrefs.has(resolved)) continue;

      const text = getVisibleText(a);
      if (!text || text.length > 100) continue;

      // NOTE: We intentionally do NOT drop hidden links here. Same-origin
      // links inside collapsed nav are legitimate branch candidates —
      // click-time navigation follows the href regardless of CSS
      // visibility at snapshot time. The `visibleCount` counter above
      // is diagnostic only.

      seenHrefs.add(resolved);
      links.push({
        href: resolved,
        text: text.slice(0, 80),
        selector: buildSelector(a),
        aboveFold: isAboveFold(a),
      });
    }

    const linkStats = {
      totalAnchors,
      sameOriginCount,
      visibleCount,
      capHit,
    };

    return { title, headings, bodyText, elements, forms, links, linkStats };
  }) as Promise<PageSnapshot>;

  // Defensive: a `page.evaluate` run while the page is mid-navigation throws
  // "Execution context was destroyed, most likely because of a navigation"
  // (also "Target closed"). This is a transient race on redirecting pages
  // (e.g. an auth page that bounces to /dashboard). Not all call sites guard
  // it, so guarding here makes EVERY snapshot redirect-safe: wait for the
  // navigation to settle, then retry once. A second failure propagates (the
  // call sites that do wrap this still get their own recovery).
  try {
    return await evaluateSnapshot();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!/execution context was destroyed|target closed|because of a navigation/i.test(msg)) {
      throw err;
    }
    await page.waitForLoadState("domcontentloaded").catch(() => {});
    await page.waitForTimeout(800);
    return await evaluateSnapshot();
  }
}

// ─── Trigger Lazy Content & Animations ───

export async function triggerAnimations(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const scrollHeight = document.body?.scrollHeight ?? 0;
    if (scrollHeight === 0) return;
    const viewportHeight = window.innerHeight;
    const step = Math.floor(viewportHeight * 0.7);

    for (let y = 0; y < scrollHeight; y += step) {
      window.scrollTo(0, y);
      await new Promise((r) => setTimeout(r, 150));
    }

    window.scrollTo(0, 0);
  });
  await page.waitForTimeout(300);
}

// ─── Snapshot Diff ───

export function snapshotDiff(
  before: PageSnapshot,
  after: PageSnapshot,
): SnapshotDiffResult {
  const diffs: string[] = [];

  const headingsBefore = (before.headings || []).join("|");
  const headingsAfter = (after.headings || []).join("|");
  if (headingsBefore !== headingsAfter) {
    diffs.push("headings changed");
  }

  const labelsBefore = (before.elements || [])
    .map((e) => e.text)
    .filter(Boolean)
    .slice()
    .sort()
    .join("|");
  const labelsAfter = (after.elements || [])
    .map((e) => e.text)
    .filter(Boolean)
    .slice()
    .sort()
    .join("|");
  if (labelsBefore !== labelsAfter) {
    const countBefore = (before.elements || []).length;
    const countAfter = (after.elements || []).length;
    if (countBefore !== countAfter) {
      diffs.push(`element count ${countBefore} → ${countAfter}`);
    } else {
      diffs.push("element labels changed");
    }
  }

  const formFieldsBefore = (before.forms || []).reduce(
    (n, f) => n + (f.fields || []).length,
    0,
  );
  const formFieldsAfter = (after.forms || []).reduce(
    (n, f) => n + (f.fields || []).length,
    0,
  );
  if (formFieldsBefore !== formFieldsAfter) {
    diffs.push(`form fields ${formFieldsBefore} → ${formFieldsAfter}`);
  }

  const linksBefore = (before.links || [])
    .map((l) => l.href)
    .slice()
    .sort()
    .join("|");
  const linksAfter = (after.links || [])
    .map((l) => l.href)
    .slice()
    .sort()
    .join("|");
  if (linksBefore !== linksAfter) {
    diffs.push("links changed");
  }

  const structureChanged = diffs.length > 0;
  return {
    structureChanged,
    summary: structureChanged ? diffs.join(", ") : "same page structure",
  };
}

// ─── Content Hashing ───

/**
 * Hash the page's structural content for screenshot deduplication.
 *
 * Uses headings, button/link labels, and form field structure (tag + type
 * + name) rather than full `innerText`. This makes the hash stable across
 * form-fill states, validation messages, and minor React re-renders while
 * still distinguishing genuinely different page states (SPA quiz steps,
 * modals, new pages).
 */
export async function hashPageContent(page: Page): Promise<string> {
  const url = page.url();
  const structural = await page.evaluate(() => {
    const headings = Array.from(
      document.querySelectorAll("h1,h2,h3,h4,h5,h6"),
    )
      .map((h) => (h as HTMLElement).innerText?.trim() || "")
      .filter(Boolean)
      .join("|");

    const buttons = Array.from(
      document.querySelectorAll(
        'button,[role="button"],a[href],[class*="btn"]',
      ),
    )
      .map((el) => (el as HTMLElement).innerText?.trim() || "")
      .filter((t) => t.length > 0 && t.length < 80)
      .slice(0, 30)
      .join("|");

    const fields = Array.from(
      document.querySelectorAll("input,select,textarea"),
    )
      .map((f) => {
        const input = f as HTMLInputElement;
        return `${f.tagName}:${input.type || "text"}:${input.name || ""}`;
      })
      .join("|");

    return `${headings}|||${buttons}|||${fields}`;
  });
  const raw = `${url}||${structural}`;
  return crypto.createHash("sha256").update(raw).digest("hex").slice(0, 32);
}

export function fingerprintActions(
  actions: readonly CrawlActionTrail[],
): string {
  const key = actions.map((a) => `${a.type}::${a.label}`).join("|");
  return crypto.createHash("sha256").update(key).digest("hex").slice(0, 16);
}

// ─── Wait for Page to Settle ───

export async function waitForSettle(
  page: Page,
  timeoutMs = 3000,
): Promise<void> {
  await page
    .waitForLoadState("networkidle", { timeout: timeoutMs + 5000 })
    .catch(() => {});

  await page
    .waitForSelector(
      'button:visible, a:visible, input:visible, [role="button"]:visible',
      { timeout: timeoutMs },
    )
    .catch(() => {});
}

// ─── Full-page Screenshot ───

/**
 * Prepare the page for a clean, fully-rendered full-page screenshot.
 *
 * Modern landing pages often render large sections as blank space in a
 * naive `fullPage: true` screenshot because their content only reveals
 * after a scroll-based trigger fires. The common culprits and how this
 * helper handles each:
 *
 * | Pattern                                    | Handled by                |
 * |--------------------------------------------|---------------------------|
 * | CSS keyframe/transition fade-ins           | Freeze animations (CSS)   |
 * | Inline `style="opacity:0"`                 | Direct DOM override       |
 * | Tailwind `opacity-0 / translate-y-*` etc.  | CSS force-reveal sweep    |
 * | AOS `[data-aos]`, WOW `.wow`, Framer `whileInView` | Immediate IO + CSS |
 * | Native `<img loading="lazy">`              | Immediate IO (Chromium)   |
 * | Legacy `<img data-src="...">` lazy loaders | data-src → src promotion  |
 * | Custom `scroll`-event listeners            | Programmatic scroll-through|
 * | Content that arrives on XHR after scroll   | `networkidle` wait         |
 *
 * The IntersectionObserver patch lives in `run-crawl.ts`'s
 * `context.addInitScript` so it runs BEFORE any page script registers
 * its observers — that's the big win for reveal libraries and native
 * lazy-load. This function picks up the fallbacks: class-based reveals
 * that don't use IO, scroll-event listeners, and the networkidle wait.
 *
 * Safety on quiz/funnel pages: the scroll-through scrolls and then
 * restores to `scrollTop = 0`, so the final viewport state is unchanged
 * relative to the pre-call position. Quiz pages tested (perfectbody.me)
 * render their content immediately at load time without relying on
 * scroll, so this is a no-op risk for them.
 */
export async function prepareForScreenshot(page: Page): Promise<void> {
  // 1. Freeze CSS animations/transitions and force-reveal common
  //    scroll-reveal class patterns used by AOS, WOW, Framer Motion,
  //    Tailwind utility animations, and lazy-load libraries.
  await page
    .addStyleTag({
      content: `
      *, *::before, *::after {
        animation-delay: 0s !important;
        animation-duration: 0s !important;
        animation-play-state: paused !important;
        transition-delay: 0s !important;
        transition-duration: 0s !important;
      }
      [data-aos],
      .aos-init, .aos-animate,
      .fade, .fade-in, .fade-up, .fade-down, .fade-left, .fade-right,
      .reveal, .reveal-on-scroll, .wow, .animate, .animated,
      .animate-in, .animate-on-scroll, .in-view, .is-visible,
      [class*="opacity-0"],
      [class*="translate-y"],
      [class*="translate-x"],
      .lazy, .lazyload, .lazy-load, .lazyloaded {
        opacity: 1 !important;
        transform: none !important;
        visibility: visible !important;
      }
    `,
    })
    .catch(() => {});

  // 2. DOM-level overrides: inline opacity:0, eager-load lazy images,
  //    and promote data-src to src for legacy lazy-load libraries.
  await page
    .evaluate(() => {
      // Force-reveal inline opacity:0 elements.
      for (const el of document.querySelectorAll<HTMLElement>(
        '[style*="opacity: 0"], [style*="opacity:0"]',
      )) {
        el.style.opacity = "1";
      }
      // Eager-load native lazy images.
      for (const img of document.querySelectorAll<HTMLImageElement>(
        'img[loading="lazy"]',
      )) {
        img.loading = "eager";
      }
      // Promote data-src → src for legacy lazy-load.
      for (const img of document.querySelectorAll<HTMLImageElement>(
        "img[data-src]",
      )) {
        const dataSrc = img.getAttribute("data-src");
        if (dataSrc && (!img.src || img.src === window.location.href)) {
          img.src = dataSrc;
        }
      }
      for (const src of document.querySelectorAll<HTMLSourceElement>(
        "source[data-srcset]",
      )) {
        const dataSrcset = src.getAttribute("data-srcset");
        if (dataSrcset && !src.srcset) {
          src.srcset = dataSrcset;
        }
      }
    })
    .catch(() => {});

  // 3. Scroll-through to fire scroll-event listeners and give lazy
  //    content a chance to load. We save and restore scrollTop so the
  //    final viewport state is identical to pre-call — important for
  //    pages where scroll position affects subsequent interaction.
  await page
    .evaluate(async () => {
      const savedScrollTop = window.scrollY;
      const doc = document.documentElement;
      const stepHeight = Math.max(1, window.innerHeight);
      const totalHeight = Math.max(
        doc.scrollHeight,
        doc.offsetHeight,
        document.body?.scrollHeight ?? 0,
      );
      // Full-viewport steps with a per-step dwell so IntersectionObserver-based
      // lazy content (product carousels, image/video bands) has time to fetch
      // AND paint before we scroll past it — 50ms was too fast and left tall
      // content pages blank. Bounded by a hard TOTAL-time cap so this stays
      // cheap on short pages (quiz steps) and can't blow the crawl's wall-clock
      // budget on very tall pages (a long quiz funnel was pushed past its
      // budget and lost its checkout terminal — regression-caught). Scroll
      // position is restored below, so interaction is unaffected (R15).
      const SCROLL_BUDGET_MS = 5000;
      const deadline = Date.now() + SCROLL_BUDGET_MS;
      const steps = Math.min(60, Math.ceil(totalHeight / stepHeight));
      for (let i = 0; i <= steps; i++) {
        window.scrollTo(0, i * stepHeight);
        await new Promise((r) => setTimeout(r, 130));
        if (Date.now() > deadline) break;
      }
      window.scrollTo(0, savedScrollTop);
    })
    .catch(() => {});

  // 4. Wait for any lazy-loaded XHRs/images to settle. Capped so pages
  //    with long-polling (SSE, websockets) don't block indefinitely.
  await page
    .waitForLoadState("networkidle", { timeout: 5000 })
    .catch(() => {});

  // 5. Small settle delay for final layout adjustments after the
  //    scroll, eager-loads, and reveal callbacks have all landed.
  await page.waitForTimeout(200);
}

