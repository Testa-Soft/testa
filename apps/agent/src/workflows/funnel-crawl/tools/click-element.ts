import { z } from 'zod';
import { createPluginTool } from '../../../tools/plugin-adapter.js';
import type { Tool } from '../../../tools/tool-types.js';
import { extractPageSnapshot, snapshotDiff, waitForSettle } from '../browser/page-utils.js';
import { executeAdvanceAction } from '../crawler/actions.js';
import { detectOverlay } from '../crawler/detect-overlay.js';
import type { LlmAction } from '../schemas.js';
import type { BrowserToolContext } from './index.js';

export function createClickElementTool(ctx: BrowserToolContext): Tool {
  return createPluginTool({
    name: 'click_element',
    description:
      'Click a button, link, or interactive element by CSS selector or visible text. Returns whether the URL changed and whether page content changed after clicking.',
    inputSchema: z.object({
      selector: z.string().describe('CSS selector for the element'),
      label: z
        .string()
        .describe('Visible text of the element (used as fallback if selector fails)'),
    }),
    async execute(input) {
      // Spin guard: if this exact selector has failed 2+ times, refuse early
      const priorFailures = ctx.session.getFailureCount('click', input.selector);
      if (priorFailures >= 2) {
        return {
          success: false,
          blocked: true,
          message: `Selector "${input.label}" has failed ${priorFailures} times. Stop retrying this element — try a different selector, use run_script, or move on to a different page.`,
        };
      }

      const urlBefore = ctx.page.url();
      const before = await extractPageSnapshot(ctx.page);

      // Strategy 1: use executeAdvanceAction (selector → role lookup → force click)
      const action: LlmAction = {
        kind: 'advance',
        selector: input.selector,
        label: input.label,
        fillType: 'click',
      };

      let success = await executeAdvanceAction(
        ctx.page,
        action,
        ctx.config.waitAfterClick,
        ctx.logger,
      );

      // Strategy 2: if that failed, try clicking by exact/partial text content
      // Strip common suffixes like "button", "link" that LLMs append
      const cleanLabel = input.label.replace(/\s*(button|link|element|btn|cta)$/i, '').trim();
      const labelsToTry = cleanLabel !== input.label ? [input.label, cleanLabel] : [input.label];

      if (!success) {
        for (const label of labelsToTry) {
          if (!label) continue;
          ctx.logger.info(`    click: selector failed, trying text "${label}"`);
          try {
            const byText = ctx.page.getByText(label, { exact: false }).first();
            if (await byText.isVisible({ timeout: 2000 }).catch(() => false)) {
              await byText.click({ timeout: 5000 });
              await waitForSettle(ctx.page, ctx.config.waitAfterClick);
              success = true;
              break;
            }
          } catch {
            // text lookup also failed
          }
        }
      }

      // Strategy 3: try clicking anything that contains the label text via JS
      // Uses bidirectional substring matching (handles both "Female" in "Female button" and vice versa)
      if (!success) {
        const jsLabel = cleanLabel || input.label;
        ctx.logger.info(`    click: text lookup failed, trying JS click for "${jsLabel}"`);
        try {
          const clicked = await ctx.page.evaluate((labelText: string) => {
            const allElements = document.querySelectorAll(
              'button, a, [role="button"], [onclick], div[class*="btn"], div[class*="button"]',
            );
            const needle = labelText.toLowerCase();
            for (const el of allElements) {
              const text = (el as HTMLElement).innerText?.trim() || '';
              if (!text) continue;
              const hay = text.toLowerCase();
              // Match if either contains the other
              if (hay.includes(needle) || needle.includes(hay)) {
                (el as HTMLElement).click();
                return true;
              }
            }
            return false;
          }, jsLabel);
          if (clicked) {
            await waitForSettle(ctx.page, ctx.config.waitAfterClick);
            success = true;
          }
        } catch {
          // JS click also failed
        }
      }

      const urlAfter = ctx.page.url();
      const after = await extractPageSnapshot(ctx.page);
      const diff = snapshotDiff(before, after);

      // Detect modals/overlays/iframes that appeared after the click.
      const overlay = await detectOverlay(ctx.page);

      if (overlay) {
        ctx.logger.info(`    click: detected ${overlay.type} overlay after click`);
      }

      // Track spin: record failure or clear on success
      if (!success) {
        ctx.session.recordFailure('click', input.selector);
      } else {
        ctx.session.clearFailure('click', input.selector);
      }

      return {
        success,
        urlBefore,
        urlAfter,
        urlChanged: urlBefore !== urlAfter,
        pageChanged: diff.structureChanged || overlay !== null,
        changeSummary: diff.summary,
        ...(overlay
          ? {
              overlayDetected: true,
              overlayType: overlay.type,
              overlayPreview: overlay.text,
            }
          : {}),
      };
    },
  });
}
