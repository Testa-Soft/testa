import { describe, expect, it } from 'vitest';
import { selectPrompt } from '../../../../src/workflows/funnel-crawl/crawler/llm-fallback.js';

describe('selectPrompt — Phase 3F mode-aware routing', () => {
  it('checkout pageType always wins, regardless of mode', () => {
    const funnelCheckout = selectPrompt('checkout', 'funnel');
    const ecomCheckout = selectPrompt('checkout', 'ecommerce');
    const landingCheckout = selectPrompt('checkout', 'landing');
    // All three should be the checkout prompt
    expect(funnelCheckout).toBe(ecomCheckout);
    expect(ecomCheckout).toBe(landingCheckout);
    expect(funnelCheckout).toMatch(/checkout and payment pages/i);
  });

  it('ecommerce mode picks the ecommerce buy-walk prompt', () => {
    const p = selectPrompt('landing', 'ecommerce');
    expect(p).toMatch(/ECOMMERCE STORE/);
    expect(p).toMatch(/buy flow/);
    expect(p).toMatch(/add to cart/i);
  });

  it('landing mode picks the landing prompt', () => {
    const p = selectPrompt('quiz', 'landing');
    expect(p).toMatch(/main CTA or distinct navigable sections/i);
  });

  it('funnel mode picks the funnel prompt', () => {
    const p = selectPrompt('landing', 'funnel');
    expect(p).toMatch(/funnel/i);
    expect(p).toMatch(/screenshotting every distinct page state/i);
  });

  it('legacy fallback: no mode → uses pageType (funnel for quiz)', () => {
    const p = selectPrompt('quiz');
    expect(p).toMatch(/funnel/i);
  });

  it('legacy fallback: no mode → landing pageType picks landing prompt', () => {
    const p = selectPrompt('landing');
    expect(p).toMatch(/main CTA or distinct navigable sections/i);
  });

  it('legacy fallback: no mode + unknown pageType → funnel prompt (safest default)', () => {
    const p = selectPrompt(undefined);
    expect(p).toMatch(/funnel/i);
  });

  it('ecommerce prompt explicitly forbids cross-origin drift to PayPal/Stripe', () => {
    const p = selectPrompt('landing', 'ecommerce');
    // Critical guardrail — drift to third-party payment killed buy walks
    expect(p).toMatch(/Follow off-origin redirects to PayPal\/Stripe\/Apple Pay/);
  });

  it('landing prompt focuses on signup-register over login', () => {
    const p = selectPrompt('landing', 'landing');
    expect(p).toMatch(/"Register" \/ "Sign up"/);
    expect(p).toMatch(/login/i);
  });

  it('ecommerce prompt instructs handling of Cloudflare/Just a moment pages', () => {
    const p = selectPrompt('landing', 'ecommerce');
    expect(p).toMatch(/Just a moment/);
    expect(p).toMatch(/loading/);
  });
});
