import { z } from "zod";
import type { Tool } from "../../../tools/tool-types.js";
import { createPluginTool } from "../../../tools/plugin-adapter.js";
import type { BrowserToolContext } from "./index.js";

export function createReportFindingsTool(_ctx: BrowserToolContext): Tool {
  return createPluginTool({
    name: "report_findings",
    description:
      "Signal that crawling is complete and report a summary. Call this when you've explored all reachable goal paths.",
    inputSchema: z.object({
      summary: z
        .string()
        .describe("Brief summary of what was found"),
    }),
    async execute(_input) {
      return { acknowledged: true };
    },
  });
}
