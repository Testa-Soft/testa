import type { Page } from 'playwright';

export interface OverlayInfo {
  readonly type: 'dialog' | 'modal' | 'payment_iframe' | 'iframe';
  readonly text: string;
}

/**
 * Detect modals/overlays/iframes that may have appeared after a click.
 * Catches Stripe checkout popups, signup modals, etc. that don't change
 * the URL but DO represent a new page state.
 *
 * Extracted from click-element tool so both the tool wrapper and the
 * heuristic crawl loop can reuse this logic.
 */
export async function detectOverlay(page: Page): Promise<OverlayInfo | null> {
  return page
    .evaluate(() => {
      // Check for new dialog/modal elements
      const dialogs = document.querySelectorAll(
        'dialog[open], [role="dialog"], [aria-modal="true"]',
      );
      for (const d of dialogs) {
        const style = window.getComputedStyle(d);
        if (style.display !== 'none' && style.visibility !== 'hidden') {
          return {
            type: 'dialog' as const,
            text: (d as HTMLElement).innerText?.slice(0, 200) || '',
          };
        }
      }

      // Check for high-z-index overlays (modals, checkout popups)
      const candidates = document.querySelectorAll(
        '[class*="modal"], [class*="overlay"], [class*="popup"], [class*="drawer"], [class*="checkout"]',
      );
      for (const el of candidates) {
        const style = window.getComputedStyle(el);
        if (
          style.display !== 'none' &&
          style.visibility !== 'hidden' &&
          (style.position === 'fixed' || style.position === 'absolute') &&
          Number.parseInt(style.zIndex || '0', 10) > 50
        ) {
          return {
            type: 'modal' as const,
            text: (el as HTMLElement).innerText?.slice(0, 200) || '',
          };
        }
      }

      // Check for new iframes (Stripe, payment processors)
      const iframes = document.querySelectorAll('iframe');
      for (const iframe of iframes) {
        const src = iframe.src || '';
        if (
          src.includes('stripe') ||
          src.includes('checkout') ||
          src.includes('pay') ||
          src.includes('billing')
        ) {
          return { type: 'payment_iframe' as const, text: `iframe: ${src}` };
        }
        // Large visible iframes are likely checkout/signup forms
        const rect = iframe.getBoundingClientRect();
        if (rect.width > 200 && rect.height > 200) {
          const style = window.getComputedStyle(iframe);
          if (style.display !== 'none') {
            return { type: 'iframe' as const, text: `iframe: ${src || '(no src)'}` };
          }
        }
      }

      return null;
    })
    .catch(() => null);
}
