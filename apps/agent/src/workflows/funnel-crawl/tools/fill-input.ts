import { z } from 'zod';
import { createPluginTool } from '../../../tools/plugin-adapter.js';
import type { Tool } from '../../../tools/tool-types.js';
import { waitForSettle } from '../browser/page-utils.js';
import { executeFillAction } from '../crawler/actions.js';
import type { LlmAction } from '../schemas.js';
import type { BrowserToolContext } from './index.js';

export function createFillInputTool(ctx: BrowserToolContext): Tool {
  return createPluginTool({
    name: 'fill_input',
    description:
      'Fill a form field with a value. Supports text, email, select dropdowns, checkboxes, and radio buttons. For checkboxes, also handles button-styled checkboxes common on marketing sites.',
    inputSchema: z.object({
      selector: z.string(),
      label: z.string(),
      fillType: z.enum(['text', 'email', 'select', 'checkbox', 'radio', 'click']),
      value: z.string().optional(),
    }),
    async execute(input) {
      // Spin guard
      const priorFailures = ctx.session.getFailureCount('fill', input.selector);
      if (priorFailures >= 2) {
        return {
          success: false,
          blocked: true,
          message: `Fill for "${input.label}" has failed ${priorFailures} times. Try a different selector, use run_script to fill via JS, or move on.`,
        };
      }

      const action: LlmAction = {
        kind: 'fill',
        selector: input.selector,
        label: input.label,
        fillType: input.fillType,
        value: input.value,
      };

      let success = await executeFillAction(ctx.page, action, ctx.logger);

      // Fallback for checkbox/radio: try clicking by visible text.
      // Marketing sites often use <button> or <div> elements styled
      // as checkboxes — executeFillAction's check() won't work on
      // those, but a text-based click will.
      if (
        !success &&
        (input.fillType === 'checkbox' || input.fillType === 'radio') &&
        input.label
      ) {
        ctx.logger.info(`    fill: checkbox/radio failed, trying text click for "${input.label}"`);
        try {
          const byText = ctx.page.getByText(input.label, { exact: false }).first();
          if (await byText.isVisible({ timeout: 2000 }).catch(() => false)) {
            await byText.click({ timeout: 5000 });
            await waitForSettle(ctx.page, 500);
            success = true;
          }
        } catch {
          /* text click also failed */
        }
      }

      // Track spin
      if (!success) {
        ctx.session.recordFailure('fill', input.selector);
      } else {
        ctx.session.clearFailure('fill', input.selector);
      }

      return {
        success,
        message: success
          ? `Filled "${input.label}" successfully`
          : `Failed to fill "${input.label}"`,
      };
    },
  });
}
