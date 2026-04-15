import { z } from "zod";
import type { Tool } from "../../../tools/tool-types.js";
import { createPluginTool } from "../../../tools/plugin-adapter.js";
import { dismissPopups } from "../browser/page-utils.js";
import { preparePageForCrawling } from "../crawler/actions.js";
import type { BrowserToolContext } from "./index.js";

export function createNavigateToTool(ctx: BrowserToolContext): Tool {
  return createPluginTool({
    name: "navigate_to",
    description:
      "Navigate to a URL. Prepares the page for interaction (dismisses popups, triggers animations).",
    inputSchema: z.object({
      url: z.string(),
    }),
    async execute(input) {
      try {
        await ctx.page.goto(input.url, {
          waitUntil: "domcontentloaded",
          timeout: 30_000,
        });
        await preparePageForCrawling(ctx.page);
        await dismissPopups(ctx.page);

        const finalUrl = ctx.page.url();
        ctx.session.markUrlVisited(finalUrl);

        return {
          success: true,
          finalUrl,
          title: await ctx.page.title(),
        };
      } catch (_err) {
        return {
          success: false,
          finalUrl: ctx.page.url(),
          title: "",
        };
      }
    },
  });
}
