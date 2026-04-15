import { z } from "zod";
import type { Tool } from "../../../tools/tool-types.js";
import { createPluginTool } from "../../../tools/plugin-adapter.js";
import type { BrowserToolContext } from "./index.js";

export function createRunScriptTool(ctx: BrowserToolContext): Tool {
  return createPluginTool({
    name: "run_script",
    description:
      "Execute JavaScript in the browser page context. Use when standard tools aren't enough — inspect event listeners, query shadow DOM, trigger hover states, extract computed styles, etc.",
    inputSchema: z.object({
      code: z
        .string()
        .describe("JavaScript code to execute in the browser page context"),
    }),
    async execute(input) {
      try {
        const result: unknown = await ctx.page.evaluate(input.code);
        return { result: JSON.stringify(result) ?? "undefined" };
      } catch (err) {
        return {
          result: null,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
  });
}
