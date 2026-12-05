/**
 * A/B probe for the fixed-overlay relocation in `captureFullPage`.
 *
 * For each URL: prepares the page exactly like the crawler does, takes a RAW
 * `fullPage` screenshot (the old behaviour), then takes one through the
 * shipped `captureFullPage` path (the new behaviour), and asserts the live
 * DOM is byte-identical afterwards — no leftover marker attributes, no
 * leftover inline `translate`, scroll offset and `scrollHeight` unchanged.
 *
 *   npx tsx scripts/fixed-overlay-probe.ts [url ...]
 *
 * Env: PROBE_WIDTH / PROBE_HEIGHT (default 390x844, the mobile audit
 * viewport), PROBE_OUT (output directory).
 */
import { chromium } from "playwright";
import { mkdirSync, writeFileSync } from "node:fs";
import {
  prepareForScreenshot,
  dismissPopups,
} from "../src/workflows/funnel-crawl/browser/page-utils.js";
import { captureFullPage } from "../src/workflows/funnel-crawl/browser/page-capture.js";

const INIT = `if(typeof globalThis.__name==='undefined'){globalThis.__name=function(t){return t};}
if(typeof globalThis.__defProp==='undefined'){globalThis.__defProp=Object.defineProperty;}`;

const DEFAULT_URLS = [
  "https://onprotein.co/",
  "https://onprotein.co/cart",
  "https://onprotein.co/collections/all",
  "https://onprotein.co/products/onpro-whey-protein-sticks",
];

const urls = process.argv.slice(2).length ? process.argv.slice(2) : DEFAULT_URLS;
const width = Number(process.env["PROBE_WIDTH"] ?? 390);
const height = Number(process.env["PROBE_HEIGHT"] ?? 844);
const outDir = process.env["PROBE_OUT"] ?? "./storage/fixed-overlay-probe";

function slug(url: string): string {
  return (
    new URL(url).pathname.replace(/[^a-z0-9]+/gi, "_").replace(/^_|_$/g, "") ||
    "home"
  );
}

(async () => {
  mkdirSync(outDir, { recursive: true });

  // Plain viewport context — matches the deployed crawl (DPR 1), so the
  // output is directly comparable to the stored audit screenshots.
  const browser = await chromium.launch({ headless: true });
  const ctx = await browser.newContext({
    viewport: { width, height },
    ignoreHTTPSErrors: true,
  });

  for (const url of urls) {
    const name = slug(url);
    const page = await ctx.newPage();
    await page.addInitScript(INIT);

    try {
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45_000 });
      await page.waitForTimeout(2000);
      await dismissPopups(page).catch(() => {});
      await page.waitForTimeout(600);
      await dismissPopups(page).catch(() => {});
      await prepareForScreenshot(page);
      await page
        .waitForSelector("h1, h2, h3, h4, p, img, form, button", {
          timeout: 3000,
        })
        .catch(() => {});

      const pre = await page.evaluate(() => ({
        scrollY: window.scrollY,
        docHeight: document.documentElement.scrollHeight,
        fixed: [...document.querySelectorAll<HTMLElement>("body *")]
          .filter((el) => getComputedStyle(el).position === "fixed")
          .map((el) => {
            const r = el.getBoundingClientRect();
            const cs = getComputedStyle(el);
            return {
              cls: `${el.tagName.toLowerCase()}.${(el.className || "").toString().trim().split(/\s+/)[0] ?? ""}`,
              top: Math.round(r.top),
              height: Math.round(r.height),
              hidden:
                cs.display === "none" ||
                cs.visibility === "hidden" ||
                parseFloat(cs.opacity || "1") === 0 ||
                r.width < 1 ||
                r.height < 1,
            };
          }),
      }));

      // OLD behaviour: raw fullPage screenshot.
      const before = await page.screenshot({
        fullPage: true,
        type: "jpeg",
        quality: 80,
      });
      writeFileSync(`${outDir}/${name}-before.jpg`, before);

      // NEW behaviour: the shipped capture path.
      const after = await captureFullPage(page, { type: "jpeg", quality: 80 });
      writeFileSync(`${outDir}/${name}-after.jpg`, after);

      const post = await page.evaluate(() => ({
        scrollY: window.scrollY,
        docHeight: document.documentElement.scrollHeight,
        leftoverMarkers: document.querySelectorAll(
          "[data-testa-fixed-idx], [data-testa-fixed-shift]",
        ).length,
        leftoverTranslate: [
          ...document.querySelectorAll<HTMLElement>("body *"),
        ].filter(
          (el) => getComputedStyle(el).position === "fixed" && el.style.translate,
        ).length,
      }));

      const visible = pre.fixed.filter((f) => !f.hidden);
      const bottomAnchored = visible.filter(
        (f) => f.top + f.height / 2 >= height * 0.6 && f.height <= height * 0.6,
      );

      console.log(
        JSON.stringify(
          {
            url,
            viewport: `${width}x${height}`,
            docHeight: pre.docHeight,
            visibleFixed: visible.map((f) => `${f.cls}@${f.top}+${f.height}`),
            expectedShift: bottomAnchored.map((f) => f.cls),
            beforeBytes: before.length,
            afterBytes: after.length,
            domClean:
              post.leftoverMarkers === 0 &&
              post.leftoverTranslate === 0 &&
              post.scrollY === pre.scrollY &&
              post.docHeight === pre.docHeight,
            post,
          },
          null,
          1,
        ),
      );
    } catch (err) {
      console.log(
        JSON.stringify({ url, error: (err as Error).message.split("\n")[0] }),
      );
    } finally {
      await page.close();
    }
  }

  await browser.close();
})();
