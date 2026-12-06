import { z } from 'zod';
import { createPluginTool } from '../../../tools/plugin-adapter.js';
import type { Tool } from '../../../tools/tool-types.js';
import { hashPageContent } from '../browser/page-utils.js';
import type { BrowserToolContext } from './index.js';

export function createCheckPageStateTool(ctx: BrowserToolContext): Tool {
  let lastHash: string | null = null;

  return createPluginTool({
    name: 'check_page_state',
    description:
      'Check if page content has changed since last check. Useful after waiting for async content or delayed state transitions.',
    inputSchema: z.object({
      waitMs: z.number().int().min(0).max(10000).default(0),
    }),
    async execute(input) {
      if (input.waitMs > 0) {
        await new Promise((r) => setTimeout(r, input.waitMs));
      }

      const contentHash = await hashPageContent(ctx.page);
      const changed = contentHash !== lastHash;
      lastHash = contentHash;

      return {
        contentHash,
        changed,
        currentUrl: ctx.page.url(),
      };
    },
  });
}
