import { z } from "zod";
import type { Tool } from "../../../tools/tool-types.js";
import { createPluginTool } from "../../../tools/plugin-adapter.js";
import { dismissPopups } from "../browser/page-utils.js";
import type { BrowserToolContext } from "./index.js";

export function createDismissPopupsTool(ctx: BrowserToolContext): Tool {
  return createPluginTool({
    name: "dismiss_popups",
    description:
      "Dismiss cookie banners, consent modals, login popups, and overlay dialogs.",
    inputSchema: z.object({}),
    async execute(_input) {
      await dismissPopups(ctx.page);
      return { dismissed: true };
    },
  });
}
