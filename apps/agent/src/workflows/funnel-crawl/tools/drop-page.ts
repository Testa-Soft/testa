import { z } from 'zod';
import { createPluginTool } from '../../../tools/plugin-adapter.js';
import type { Tool } from '../../../tools/tool-types.js';
import type { BrowserToolContext } from './index.js';

export function createDropPageTool(ctx: BrowserToolContext): Tool {
  return createPluginTool({
    name: 'drop_page',
    description:
      "Drop a previously captured page by its sequence number to free up one slot in the page budget. Use this when you're running low on budget but still need to reach a terminal page (checkout/payment). The dropped page will NOT appear in the final output. Prefer dropping intermediate quiz steps or duplicate-feeling pages over terminals or unique states.",
    inputSchema: z.object({
      pageSeq: z
        .number()
        .int()
        .describe('The sequence number of the page to drop (from take_screenshot output)'),
      reason: z
        .string()
        .describe(
          "Brief reason for dropping this page (e.g. 'intermediate quiz step, similar to page 3')",
        ),
    }),
    async execute(input) {
      const removed = ctx.session.removePage(input.pageSeq);
      if (!removed) {
        return {
          success: false,
          message: `No page found with seq ${input.pageSeq}. Check the page sequence numbers from your previous take_screenshot calls.`,
        };
      }

      const stats = ctx.session.getStats();
      ctx.logger.info(
        `Dropped page ${input.pageSeq} (${removed.title}): ${input.reason} — ${stats.pagesRemaining} slots remaining`,
      );

      return {
        success: true,
        droppedPage: {
          seq: removed.seq,
          url: removed.url,
          title: removed.title,
          pageType: removed.pageType,
        },
        ...stats,
      };
    },
  });
}
