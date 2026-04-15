import { z } from "zod";
import type { Tool } from "../../../tools/tool-types.js";
import { createPluginTool } from "../../../tools/plugin-adapter.js";
import { extractPageSnapshot } from "../browser/page-utils.js";
import type { BrowserToolContext } from "./index.js";

export function createGetPageSnapshotTool(ctx: BrowserToolContext): Tool {
  return createPluginTool({
    name: "get_page_snapshot",
    description:
      "Get a structured snapshot of the current page including title, headings, interactive elements (buttons, inputs, links), forms, and same-origin navigation links. Also returns the list of URLs already visited this session so you can avoid revisiting them.",
    inputSchema: z.object({}),
    async execute(_input) {
      const snapshot = await extractPageSnapshot(ctx.page);
      return {
        url: ctx.page.url(),
        ...snapshot,
        visitedUrls: ctx.session.getVisitedUrls(),
        pagesScreenshotted: ctx.session.getPages().length,
        ...ctx.session.getStats(),
      };
    },
  });
}
