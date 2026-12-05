import { z } from "zod";
import type { Tool } from "../../../tools/tool-types.js";
import { createPluginTool } from "../../../tools/plugin-adapter.js";
import { capturePage } from "../crawler/capture-page.js";
import type { BrowserToolContext } from "./index.js";

export function createTakeScreenshotTool(ctx: BrowserToolContext): Tool {
  return createPluginTool({
    name: "take_screenshot",
    description:
      "Capture a full-page screenshot of the current page plus per-section screenshots, and record them. Call this whenever you arrive at a new page state or after content changes significantly. Returns page metadata if captured, or alreadyCaptured=true if this exact state was already recorded.",
    inputSchema: z.object({
      pageType: z
        .enum([
          "quiz",
          "form",
          "landing",
          "product_listing",
          "product",
          "checkout",
          "results",
          "loading",
          "other",
        ])
        .default("other")
        .describe("What kind of page this is"),
      isTerminal: z
        .boolean()
        .default(false)
        .describe(
          "True if this is a terminal page (payment form, confirmation, login gate)",
        ),
      reasoning: z
        .string()
        .default("")
        .describe("Brief note about why this page was captured"),
    }),
    async execute(input) {
      const result = await capturePage({
        page: ctx.page,
        store: ctx.store,
        session: ctx.session,
        logger: ctx.logger,
        config: {
          viewportWidth: ctx.config.viewportWidth,
          viewportHeight: ctx.config.viewportHeight,
        },
        pageType: input.pageType,
        isTerminal: input.isTerminal,
        reasoning: input.reasoning,
      });

      if (result.capReached) {
        const stats = result.capStats!;
        return {
          capReached: true,
          message: `Page cap (${stats.maxPages}) reached — ${stats.pagesCaptured} pages captured, ${stats.terminalsFound} terminals found. Drop a less-important page with drop_page to free a slot, or call report_findings to finish.`,
          ...stats,
        };
      }

      if (result.alreadyCaptured) {
        return { alreadyCaptured: true };
      }

      return {
        pageSeq: result.pageSeq,
        url: result.url,
        title: result.title,
        sectionCount: result.sectionCount,
        screenshotPath: result.screenshotPath,
        alreadyCaptured: false,
      };
    },
  });
}
