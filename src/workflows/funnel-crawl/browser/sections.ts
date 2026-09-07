/// <reference lib="dom" />
import type { Page } from "playwright";
import type { SectionInfo } from "../types.js";

/**
 * Detect logical page sections using DOM heuristics.
 *
 * Priority order:
 *   1. Semantic landmarks: main, header, footer, nav, aside, [role="main"], etc.
 *   2. Explicit containers: section, article
 *   3. Large visually distinct blocks: div/section ≥60% viewport width, ≥200px tall
 *
 * Nested candidates are deduplicated: if any ancestor is already included,
 * the descendant is skipped (unless the ancestor is the page-level wrapper
 * that covers ~95% of the document).
 *
 * The returned selectors are stable CSS paths that can be passed to
 * `page.locator(selector).screenshot(...)`.
 */
export async function detectSections(page: Page): Promise<SectionInfo[]> {
  return page.evaluate(() => {
    interface RawSection {
      selector: string;
      tag: string;
      role: string | undefined;
      label: string;
      headingText: string | undefined;
      bounds: { x: number; y: number; width: number; height: number };
      elementCount: number;
      depth: number;
      el: Element;
    }

    const LANDMARK_TAGS = new Set([
      "main",
      "header",
      "footer",
      "nav",
      "aside",
    ]);
    const EXPLICIT_TAGS = new Set(["section", "article"]);
    const MIN_HEIGHT = 200;
    const MIN_WIDTH_FRACTION = 0.6;
    const MAX_HEIGHT_FRACTION_OF_DOC = 0.95;
    const MAX_SECTIONS = 24;

    const buildSelector = (el: Element): string => {
      const htmlEl = el as HTMLElement;
      // SVG elements expose `.id` as an SVGAnimatedString, not a string —
      // read via attribute + coerce. (Mirror of page-utils.ts fix.)
      const rawId = htmlEl.getAttribute("id");
      const idStr = typeof rawId === "string" ? rawId : "";
      if (idStr) {
        if (/^[a-zA-Z_-][a-zA-Z0-9_-]*$/.test(idStr)) {
          return `#${idStr}`;
        }
        return `[id="${idStr.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"]`;
      }

      const dataTestId =
        htmlEl.getAttribute("data-testid") ||
        htmlEl.getAttribute("data-test");
      if (dataTestId) return `[data-testid="${CSS.escape(dataTestId)}"]`;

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
          parts.length >= 2 &&
          document.querySelectorAll(candidate).length === 1
        ) {
          return candidate;
        }

        current = parent;
      }
      return parts.join(" > ");
    };

    const depthOf = (el: Element): number => {
      let d = 0;
      let n: Element | null = el;
      while (n && n !== document.body) {
        d++;
        n = n.parentElement;
      }
      return d;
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
      return rect.width > 0 && rect.height > 0;
    };

    const findHeading = (el: Element): string | undefined => {
      const h = el.querySelector("h1, h2, h3, h4, h5, h6");
      if (!h) return undefined;
      const text = ((h as HTMLElement).innerText || h.textContent || "").trim();
      return text || undefined;
    };

    const labelFor = (
      el: Element,
      heading: string | undefined,
    ): string => {
      const aria = el.getAttribute("aria-label");
      if (aria && aria.trim()) return aria.trim();
      if (heading) return heading;
      const role = el.getAttribute("role");
      if (role) return role;
      const tag = el.tagName.toLowerCase();
      if (LANDMARK_TAGS.has(tag)) return tag;
      return tag;
    };

    const roleOf = (el: Element): string | undefined => {
      const explicit = el.getAttribute("role");
      if (explicit) return explicit;
      const tag = el.tagName.toLowerCase();
      if (LANDMARK_TAGS.has(tag)) return tag;
      return undefined;
    };

    const countInteractive = (el: Element): number => {
      return el.querySelectorAll(
        'a[href], button, input, select, textarea, [role="button"], [onclick]',
      ).length;
    };

    const docHeight = Math.max(
      document.documentElement.scrollHeight,
      document.body?.scrollHeight ?? 0,
      document.documentElement.clientHeight,
    );
    const viewportWidth = Math.max(
      window.innerWidth,
      document.documentElement.clientWidth,
    );

    const seen = new Set<Element>();
    const raws: RawSection[] = [];

    const tryAdd = (el: Element): void => {
      if (seen.has(el)) return;
      if (!isVisible(el)) return;

      const rect = el.getBoundingClientRect();
      // Absolute bounds in document coordinates
      const absX = rect.x + window.scrollX;
      const absY = rect.y + window.scrollY;
      const width = rect.width;
      const height = rect.height;

      if (width < 1 || height < 1) return;
      if (height >= docHeight * MAX_HEIGHT_FRACTION_OF_DOC) return;
      if (height < MIN_HEIGHT) return;
      if (width < viewportWidth * MIN_WIDTH_FRACTION) return;

      // Dedup: skip if any ancestor is already a captured section
      let ancestor: Element | null = el.parentElement;
      while (ancestor && ancestor !== document.body) {
        if (seen.has(ancestor)) return;
        ancestor = ancestor.parentElement;
      }

      const heading = findHeading(el);
      const label = labelFor(el, heading);
      seen.add(el);
      raws.push({
        selector: buildSelector(el),
        tag: el.tagName.toLowerCase(),
        role: roleOf(el),
        label,
        headingText: heading,
        bounds: { x: absX, y: absY, width, height },
        elementCount: countInteractive(el),
        depth: depthOf(el),
        el,
      });
    };

    // Pass 1: Semantic landmarks
    const landmarkSelectors = [
      "main",
      "header",
      "footer",
      "nav",
      "aside",
      '[role="main"]',
      '[role="banner"]',
      '[role="contentinfo"]',
      '[role="navigation"]',
      '[role="complementary"]',
    ];
    for (const sel of landmarkSelectors) {
      document.querySelectorAll(sel).forEach(tryAdd);
    }

    // Pass 2: Explicit containers — section, article
    for (const tag of EXPLICIT_TAGS) {
      document.querySelectorAll(tag).forEach(tryAdd);
    }

    // A bare <div> counts as a distinct section ONLY if it carries real
    // identity — a heading, an aria-label, or a human-authored id. Anonymous
    // layout-wrapper divs were the source of the "div" / "section_part_2/3/4"
    // over-segmentation noise (25 incoherent sections on a long page). Real
    // unlabeled sections still come through as <section>/<article>/landmarks
    // in Passes 1–2, which are added unconditionally.
    const hasIdentity = (el: Element): boolean => {
      if (findHeading(el)) return true;
      const aria = el.getAttribute("aria-label");
      if (aria && aria.trim().length > 0) return true;
      const id = (el.getAttribute("id") || "").trim();
      // Authored id (has letters, not too long, not a hash) — skip
      // framework-generated hashes like "a1b2c3d4e5f6...".
      if (id && /[a-zA-Z]/.test(id) && id.length <= 40 && !/^[0-9a-f]{16,}$/i.test(id)) {
        return true;
      }
      return false;
    };

    // Pass 3: Large visually distinct divs (top-down by depth so ancestors
    // are visited first and nested ones skip via the ancestor check).
    const divCandidates = Array.from(
      document.querySelectorAll<HTMLElement>("div"),
    )
      .filter((el) => {
        const rect = el.getBoundingClientRect();
        return (
          rect.width >= viewportWidth * MIN_WIDTH_FRACTION &&
          rect.height >= MIN_HEIGHT &&
          rect.height < docHeight * MAX_HEIGHT_FRACTION_OF_DOC &&
          hasIdentity(el)
        );
      })
      .sort((a, b) => depthOf(a) - depthOf(b));
    for (const el of divCandidates) {
      if (raws.length >= MAX_SECTIONS) break;
      tryAdd(el);
    }

    // Sort final results by vertical position so they're in reading order.
    raws.sort((a, b) => a.bounds.y - b.bounds.y);

    return raws.slice(0, MAX_SECTIONS).map((r) => {
      // Drop the live Element reference before serialization.
      const { el, ...rest } = r;
      void el;
      return rest;
    });
  }) as Promise<SectionInfo[]>;
}

