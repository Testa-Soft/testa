import { describe, expect, it } from 'vitest';
import {
  scoreCta,
  scoreLink,
} from '../../../../src/workflows/funnel-crawl/crawler/action-recipes.js';
import { getPolicyForMode } from '../../../../src/workflows/funnel-crawl/mode/policy.js';

describe('getPolicyForMode', () => {
  it('returns the funnel policy by default for unknown modes', () => {
    // @ts-expect-error testing fallback path
    expect(getPolicyForMode('nonsense').mode).toBe('funnel');
  });

  it('funnel policy has empty extra CTA priority and branchCap=5', () => {
    const p = getPolicyForMode('funnel');
    expect(p.extraCtaPriority).toHaveLength(0);
    expect(p.branchCap).toBe(5);
    expect(p.promptKind).toBe('funnel');
  });

  it('ecommerce policy has extra CTAs and wider branchCap', () => {
    const p = getPolicyForMode('ecommerce');
    expect(p.extraCtaPriority.length).toBeGreaterThan(0);
    expect(p.branchCap).toBe(7);
    expect(p.promptKind).toBe('ecommerce');
  });

  it('landing policy has signup/pricing/demo boosts', () => {
    const p = getPolicyForMode('landing');
    expect(p.extraCtaPriority.length).toBeGreaterThan(0);
    expect(p.promptKind).toBe('landing');
  });
});

describe('scoreLink — funnel mode (backward-compatibility)', () => {
  it("excludes about us / faq / blog (today's behavior)", () => {
    expect(scoreLink('About us', null)).toBe(0);
    expect(scoreLink('FAQ', null)).toBe(0);
    expect(scoreLink('Blog', null)).toBe(0);
    expect(scoreLink('Contact us', null)).toBe(0);
  });

  it('scores normal nav links at baseline 10', () => {
    expect(scoreLink('Features', null)).toBe(10);
  });

  it('scores buy/checkout CTAs higher', () => {
    expect(scoreLink('Buy now', null)).toBeGreaterThan(50);
  });

  it('filters social media href', () => {
    expect(scoreLink('Follow us', 'https://instagram.com/x')).toBe(0);
  });
});

describe('scoreLink — ecommerce mode', () => {
  it('KEEPS about us / blog (real templates for the audit)', () => {
    // Note: "FAQ" matches the universal LANGUAGE_SELECTOR_RE (2-3 uppercase
    // letters) and is excluded as a language selector before mode logic
    // runs. That is a pre-Phase-3 quirk, not a mode policy concern.
    expect(scoreLink('About us', null, 'ecommerce')).toBeGreaterThan(0);
    expect(scoreLink('Blog', null, 'ecommerce')).toBeGreaterThan(0);
    expect(scoreLink('Frequently asked questions', null, 'ecommerce')).toBeGreaterThan(0);
  });

  it('still excludes login/terms/privacy in ecommerce mode', () => {
    expect(scoreLink('Login', null, 'ecommerce')).toBe(0);
    expect(scoreLink('Terms', null, 'ecommerce')).toBe(0);
    expect(scoreLink('Privacy', null, 'ecommerce')).toBe(0);
  });

  it('boosts add-to-cart', () => {
    const funnel = scoreLink('Add to cart', null, 'funnel');
    const ecom = scoreLink('Add to cart', null, 'ecommerce');
    expect(ecom).toBeGreaterThan(funnel);
  });

  it('boosts Cart / Krepselis (Lithuanian)', () => {
    expect(scoreLink('Krepšelis', null, 'ecommerce')).toBeGreaterThan(50);
  });
});

describe('scoreLink — landing mode', () => {
  it('KEEPS about us in landing mode (audit fuel)', () => {
    expect(scoreLink('About us', null, 'landing')).toBeGreaterThan(0);
  });

  it('boosts pricing / demo / signup / contact CTAs', () => {
    expect(scoreLink('See pricing', null, 'landing')).toBeGreaterThan(50);
    expect(scoreLink('Book a demo', null, 'landing')).toBeGreaterThan(50);
    expect(scoreLink('Contact us', null, 'landing')).toBeGreaterThan(40);
  });

  it("contact us is plain baseline in funnel mode (today's behavior)", () => {
    // FUNNEL_EXCLUDE_RE has 'contact us' in the excluded list, so funnel
    // mode returns 0. Landing/Ecommerce keep contact as a real branch.
    expect(scoreLink('Contact us', null, 'funnel')).toBe(0);
    expect(scoreLink('Contact us', null, 'ecommerce')).toBeGreaterThan(0);
  });
});

describe('scoreCta — mode boosts', () => {
  it("ecommerce boost beats default funnel score for 'Add to cart'", () => {
    expect(scoreCta('Add to cart', 'ecommerce')).toBe(95);
    // In funnel mode 'Add to cart' is in the universal CTA list at 75
    expect(scoreCta('Add to cart', 'funnel')).toBe(75);
  });

  it('returns 0 for unrecognized text in any mode', () => {
    expect(scoreCta('Lorem ipsum', 'funnel')).toBe(0);
    expect(scoreCta('Lorem ipsum', 'ecommerce')).toBe(0);
    expect(scoreCta('Lorem ipsum', 'landing')).toBe(0);
  });
});
