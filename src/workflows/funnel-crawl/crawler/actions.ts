/// <reference lib="dom" />
import type { Page } from "playwright";
import type { LlmAction } from "../schemas.js";
import type { CrawlerLogger } from "../types.js";
import { waitForSettle } from "../browser/page-utils.js";

/**
 * Sanitize a CSS selector that may contain special characters Playwright
 * can't parse (e.g. `#redeem-50%-off` — the `%` is invalid in CSS).
 *
 * Strategy: if the selector starts with `#` and contains chars outside
 * the CSS ident grammar ([a-zA-Z0-9_-]), rewrite it to an attribute
 * selector `[id="..."]` which doesn't require escaping.
 *
 * Also handles CSS-escaped ident sequences (e.g. `#foo\ bar\?`) by
 * un-escaping them before rewriting to `[id="foo bar?"]`.
 */
const sanitizeSelector = (selector: string): string => {
  // Handle jQuery :contains() — not valid CSS.
  if (selector.includes(":contains(")) {
    return "[data-sanitized-invalid]";
  }

  if (!selector.startsWith("#")) return selector;

  // Walk the CSS ident after # (respecting backslash escape sequences)
  let i = 1; // skip #
  while (i < selector.length) {
    if (selector[i] === "\\" && i + 1 < selector.length) {
      i += 2; // escaped char is part of the ident
    } else if (/[a-zA-Z0-9_-]/.test(selector[i]!)) {
      i++;
    } else {
      break; // end of ident (combinator, space, etc.)
    }
  }

  const cssIdent = selector.slice(1, i);
  const rest = selector.slice(i);

  // Simple ident with no escapes — return as-is
  if (/^[a-zA-Z_-][a-zA-Z0-9_-]*$/.test(cssIdent)) return selector;

  // Un-escape CSS sequences (\X → X) to recover the raw ID value,
  // then rewrite as an attribute selector where only " and \ need escaping
  const rawId = cssIdent.replace(/\\(.)/g, "$1");
  const escaped = rawId.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return `[id="${escaped}"]${rest}`;
};

/**
 * Execute a single "fill" action: text input, select, checkbox, radio, or
 * click-toggle. Mirrors executeFillAction from the original main.js.
 * Returns true on success, false on failure.
 */
export async function executeFillAction(
  page: Page,
  action: LlmAction,
  log: CrawlerLogger,
): Promise<boolean> {
  const fillType = (action.fillType || "text").toLowerCase();
  try {
    const safeSelector = sanitizeSelector(action.selector);
    let el = page.locator(safeSelector).first();
    let visible = await el.isVisible({ timeout: 2000 }).catch(() => false);

    if (!visible && action.label) {
      const byPlaceholder = page
        .getByPlaceholder(action.label, { exact: false })
        .first();
      if (
        await byPlaceholder.isVisible({ timeout: 1000 }).catch(() => false)
      ) {
        el = byPlaceholder;
        visible = true;
      } else {
        const byLabel = page.getByLabel(action.label, { exact: false }).first();
        if (await byLabel.isVisible({ timeout: 1000 }).catch(() => false)) {
          el = byLabel;
          visible = true;
        }
      }
    }

    if (!visible) {
      log.warning(
        `Fill target not visible: "${action.label}" selector="${action.selector}"`,
      );
      return false;
    }

    if (fillType === "click" || fillType === "checkbox" || fillType === "radio") {
      log.info(`    fill: clicking "${action.label}"`);
      try {
        if (fillType === "checkbox" || fillType === "radio") {
          await el.check({ timeout: 3000 });
        } else {
          await el.click({ timeout: 3000 });
        }
      } catch {
        // check() failed — the element may be a <button> styled as
        // a checkbox (common on marketing sites). Try a plain click
        // first, then fall back to sibling/parent/force strategies.
        let fallbackClicked = false;
        try {
          await el.click({ timeout: 3000 });
          fallbackClicked = true;
        } catch {
          /* plain click also failed */
        }

        if (!fallbackClicked) {
          // Try clicking a nearby button (button-styled checkboxes
          // sometimes wrap the visual in a sibling button element)
          try {
            const siblingBtn = el.locator("..").locator("button").first();
            if (
              await siblingBtn.isVisible({ timeout: 1000 }).catch(() => false)
            ) {
              await siblingBtn.click({ timeout: 3000 });
              fallbackClicked = true;
            }
          } catch {
            /* no sibling button */
          }
        }

        if (!fallbackClicked) {
          // Try clicking the parent element (label wrapping a checkbox)
          try {
            const parent = el.locator("..");
            await parent.click({ timeout: 3000 });
            fallbackClicked = true;
          } catch {
            /* parent not clickable */
          }
        }

        if (!fallbackClicked) {
          // Last resort: force-click + JS toggle for real inputs
          await el.click({ force: true, timeout: 3000 }).catch(() => {});
          await page
            .evaluate((sel: string) => {
              const input = document.querySelector(sel) as
                | HTMLInputElement
                | null;
              if (input && input.type === "checkbox") {
                input.checked = !input.checked;
                input.dispatchEvent(new Event("change", { bubbles: true }));
                input.dispatchEvent(new Event("input", { bubbles: true }));
              }
            }, safeSelector)
            .catch(() => {});
        }
      }
    } else if (fillType === "select") {
      log.info(`    fill: selecting "${action.value}" in "${action.label}"`);
      await el.selectOption(action.value || "", { timeout: 3000 });
    } else {
      log.info(`    fill: typing "${action.value}" in "${action.label}"`);

      // Use pressSequentially to type char-by-char. This triggers React's
      // synthetic onChange for each keystroke, which is critical for
      // controlled inputs that enable/disable submit buttons based on value.
      let filled = false;
      try {
        await el.click({ timeout: 2000 }); // Focus
        await el.fill("", { timeout: 2000 }); // Clear
        await el.pressSequentially(action.value || "", { delay: 20 });
        filled = true;
      } catch {
        // Fallback: Playwright fill() for non-interactive inputs
        await el.fill(action.value || "", { timeout: 3000 });
      }

      // Belt-and-suspenders: dispatch native events for React controlled inputs
      // (only needed for the fill() fallback path, but harmless for pressSequentially)
      if (!filled) {
        await el
          .evaluate((node: Element, val: string) => {
            const input = node as HTMLInputElement;
            const nativeInputValueSetter = Object.getOwnPropertyDescriptor(
              window.HTMLInputElement.prototype,
              "value",
            )?.set;
            if (nativeInputValueSetter) {
              nativeInputValueSetter.call(input, val);
            }
            input.dispatchEvent(new Event("input", { bubbles: true }));
            input.dispatchEvent(new Event("change", { bubbles: true }));
          }, action.value || "")
          .catch(() => {});
      }
    }
    // Give React time to process state updates and re-render (enables submit buttons)
    await page.waitForTimeout(500);
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.warning(`Fill action failed "${action.label}": ${msg}`);
    return false;
  }
}

/**
 * Execute a single "advance" action: forward click (CTA, continue, etc).
 * Mirrors executeAdvanceAction from the original main.js.
 */
export async function executeAdvanceAction(
  page: Page,
  action: LlmAction,
  waitAfterClick: number,
  log: CrawlerLogger,
): Promise<boolean> {
  try {
    const safeSelector = sanitizeSelector(action.selector);
    let el = page.locator(safeSelector).first();
    let visible = await el.isVisible({ timeout: 3000 }).catch(() => false);

    if (!visible && action.label) {
      // Strip common suffixes LLMs append (e.g. "Female button" → "Female")
      const cleanLabel = action.label
        .replace(/\s*(button|link|element|btn|cta)$/i, "")
        .trim();
      const labelsToTry = cleanLabel !== action.label
        ? [action.label, cleanLabel]
        : [action.label];

      for (const label of labelsToTry) {
        if (visible) break;
        log.info(
          `    advance: selector hidden, trying text lookup for "${label}"`,
        );
        const byRole = page
          .getByRole("button", { name: label, exact: false })
          .or(page.getByRole("link", { name: label, exact: false }))
          .first();
        if (await byRole.isVisible({ timeout: 2000 }).catch(() => false)) {
          el = byRole;
          visible = true;
        }
      }
    }

    if (!visible) {
      log.info(`    advance: force-clicking hidden "${action.label}"`);
      try {
        const origEl = page.locator(safeSelector).first();
        await origEl.click({ force: true, timeout: 5000 });
        await waitForSettle(page, waitAfterClick + 2000);
        return true;
      } catch (forceErr) {
        const msg = forceErr instanceof Error ? forceErr.message : String(forceErr);
        log.warning(`    advance: force-click failed "${action.label}": ${msg}`);
        return false;
      }
    }

    log.info(`    advance: clicking "${action.label}"`);

    // Check if button is disabled — wait for it to become enabled instead
    // of force-clicking (force-clicking disabled buttons never works)
    const isDisabled = await el.evaluate((node: Element) => {
      const btn = node as HTMLButtonElement;
      return btn.disabled === true || node.getAttribute("aria-disabled") === "true";
    }).catch(() => false);

    if (isDisabled) {
      log.info(`    advance: "${action.label}" is disabled, waiting up to 5s`);
      try {
        await el.evaluate((node: Element) => {
          return new Promise<void>((resolve, reject) => {
            const btn = node as HTMLButtonElement;
            if (!btn.disabled && node.getAttribute("aria-disabled") !== "true") {
              resolve();
              return;
            }
            const observer = new MutationObserver(() => {
              if (!btn.disabled && node.getAttribute("aria-disabled") !== "true") {
                observer.disconnect();
                resolve();
              }
            });
            observer.observe(node, { attributes: true, attributeFilter: ["disabled", "aria-disabled"] });
            setTimeout(() => {
              observer.disconnect();
              reject(new Error("timeout"));
            }, 5000);
          });
        });
        log.info(`    advance: "${action.label}" is now enabled`);
      } catch {
        log.warning(`    advance: "${action.label}" stayed disabled after 5s`);
        return false;
      }
    }

    try {
      await el.click({ timeout: 5000 });
    } catch {
      const href = (await el
        .evaluate((node: Element) => {
          if (node.tagName === "A" && (node as HTMLAnchorElement).href) {
            return (node as HTMLAnchorElement).href;
          }
          const parentLink = node.closest("a[href]") as HTMLAnchorElement | null;
          if (parentLink) return parentLink.href;
          const childLink = node.querySelector(
            "a[href]",
          ) as HTMLAnchorElement | null;
          if (childLink) return childLink.href;
          return null;
        })
        .catch(() => null)) as string | null;

      if (href) {
        log.info(`    advance: navigating directly to ${href}`);
        await page.goto(href, { waitUntil: "domcontentloaded", timeout: 30_000 });
      } else {
        log.info(`    advance: retrying with force=true "${action.label}"`);
        await el.click({ force: true, timeout: 5000 });
      }
    }

    await waitForSettle(page, waitAfterClick + 2000);
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.warning(`Advance action failed "${action.label}": ${msg}`);
    return false;
  }
}

/**
 * Prepare the page so that clicks from the crawler don't escape the
 * current tab. `window.open` is rewritten to navigate in-place, and
 * all `target="_blank"` links are rewritten to `_self`.
 */
export async function preparePageForCrawling(page: Page): Promise<void> {
  await page
    .evaluate(() => {
      (window as unknown as { open: (url?: string) => void }).open = (
        url?: string,
      ) => {
        if (url && url !== "about:blank") window.location.href = url;
      };
      document.querySelectorAll<HTMLAnchorElement>('a[target="_blank"]').forEach(
        (a) => {
          a.target = "_self";
        },
      );
    })
    .catch(() => {});
}
