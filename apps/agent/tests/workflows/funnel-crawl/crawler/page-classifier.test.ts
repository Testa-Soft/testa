import { describe, expect, it } from 'vitest';
import {
  classifyPage,
  detectAuthPage,
} from '../../../../src/workflows/funnel-crawl/crawler/page-classifier.js';
import type { PageSnapshot } from '../../../../src/workflows/funnel-crawl/types.js';

function makeSnapshot(overrides: Partial<PageSnapshot> = {}): PageSnapshot {
  return {
    title: '',
    headings: [],
    bodyText: '',
    elements: [],
    forms: [],
    links: [],
    ...overrides,
  };
}

describe('classifyPage', () => {
  describe('quiz detection', () => {
    it('detects a quiz page with progress indicator and option buttons', () => {
      const result = classifyPage(
        makeSnapshot({
          headings: ['What is your fitness goal?'],
          bodyText: 'Step 3 of 12. Choose the option that best describes you.',
          elements: [
            {
              tag: 'button',
              type: null,
              text: 'Lose weight',
              href: null,
              name: null,
              placeholder: null,
              required: false,
              selector: '.opt1',
              aboveFold: true,
            },
            {
              tag: 'button',
              type: null,
              text: 'Build muscle',
              href: null,
              name: null,
              placeholder: null,
              required: false,
              selector: '.opt2',
              aboveFold: true,
            },
            {
              tag: 'button',
              type: null,
              text: 'Get healthier',
              href: null,
              name: null,
              placeholder: null,
              required: false,
              selector: '.opt3',
              aboveFold: true,
            },
            {
              tag: 'button',
              type: null,
              text: 'Continue',
              href: null,
              name: null,
              placeholder: null,
              required: false,
              selector: '.continue',
              aboveFold: true,
            },
          ],
          forms: [],
        }),
      );

      expect(result.pageType).toBe('quiz');
      expect(result.confidence).toBeGreaterThanOrEqual(0.45);
      expect(result.subType).toBe('single-select');
      expect(result.signals.length).toBeGreaterThan(0);
    });

    it('detects quiz with question heading', () => {
      const result = classifyPage(
        makeSnapshot({
          headings: ['How often do you exercise?'],
          elements: [
            {
              tag: 'div',
              type: null,
              text: 'Never',
              href: null,
              name: null,
              placeholder: null,
              required: false,
              selector: '.opt1',
              aboveFold: true,
            },
            {
              tag: 'div',
              type: null,
              text: '1-2 times a week',
              href: null,
              name: null,
              placeholder: null,
              required: false,
              selector: '.opt2',
              aboveFold: true,
            },
            {
              tag: 'div',
              type: null,
              text: '3-4 times a week',
              href: null,
              name: null,
              placeholder: null,
              required: false,
              selector: '.opt3',
              aboveFold: true,
            },
            {
              tag: 'div',
              type: null,
              text: '5+ times a week',
              href: null,
              name: null,
              placeholder: null,
              required: false,
              selector: '.opt4',
              aboveFold: true,
            },
          ],
        }),
      );

      expect(result.pageType).toBe('quiz');
      expect(result.subType).toBe('single-select');
    });

    it('detects email-capture quiz subtype', () => {
      const result = classifyPage(
        makeSnapshot({
          headings: ['Enter your email to see your results?'],
          bodyText: 'Step 10 of 10',
          elements: [
            {
              tag: 'button',
              type: null,
              text: 'Continue',
              href: null,
              name: null,
              placeholder: null,
              required: false,
              selector: '.submit',
              aboveFold: true,
            },
          ],
          forms: [
            {
              selector: 'form',
              fields: [
                {
                  tag: 'input',
                  type: 'email',
                  name: 'email',
                  placeholder: 'Your email',
                  required: true,
                  selector: '#email',
                },
              ],
              submitSelector: '.submit',
            },
          ],
        }),
      );

      expect(result.pageType).toBe('quiz');
      expect(result.subType).toBe('email-capture');
    });

    it('detects text-input quiz subtype', () => {
      const result = classifyPage(
        makeSnapshot({
          headings: ['What is your current weight?'],
          bodyText: 'Question 5 / 12',
          elements: [
            {
              tag: 'button',
              type: null,
              text: 'Continue',
              href: null,
              name: null,
              placeholder: null,
              required: false,
              selector: '.next',
              aboveFold: true,
            },
          ],
          forms: [
            {
              selector: 'form',
              fields: [
                {
                  tag: 'input',
                  type: 'number',
                  name: 'weight',
                  placeholder: 'Enter weight in lbs',
                  required: true,
                  selector: '#weight',
                },
              ],
              submitSelector: null,
            },
          ],
        }),
      );

      expect(result.pageType).toBe('quiz');
      expect(result.subType).toBe('text-input');
    });
  });

  describe('form detection', () => {
    it('detects a form page with named fields and submit', () => {
      const result = classifyPage(
        makeSnapshot({
          headings: ['Create your account'],
          forms: [
            {
              selector: 'form',
              fields: [
                {
                  tag: 'input',
                  type: 'text',
                  name: 'first_name',
                  placeholder: 'First Name',
                  required: true,
                  selector: '#fname',
                },
                {
                  tag: 'input',
                  type: 'text',
                  name: 'last_name',
                  placeholder: 'Last Name',
                  required: true,
                  selector: '#lname',
                },
                {
                  tag: 'input',
                  type: 'email',
                  name: 'email',
                  placeholder: 'Email',
                  required: true,
                  selector: '#email',
                },
                {
                  tag: 'input',
                  type: 'tel',
                  name: 'phone',
                  placeholder: 'Phone',
                  required: false,
                  selector: '#phone',
                },
              ],
              submitSelector: '#submit',
            },
          ],
          elements: [
            {
              tag: 'button',
              type: 'submit',
              text: 'Create Account',
              href: null,
              name: null,
              placeholder: null,
              required: false,
              selector: '#submit',
              aboveFold: true,
            },
          ],
        }),
      );

      expect(result.pageType).toBe('form');
      expect(result.confidence).toBeGreaterThanOrEqual(0.4);
    });
  });

  describe('checkout detection', () => {
    it('detects a checkout page with payment fields', () => {
      const result = classifyPage(
        makeSnapshot({
          headings: ['Complete your purchase'],
          forms: [
            {
              selector: 'form',
              fields: [
                {
                  tag: 'input',
                  type: 'text',
                  name: 'card_number',
                  placeholder: 'Card number',
                  required: true,
                  selector: '#card',
                },
                {
                  tag: 'input',
                  type: 'text',
                  name: 'cvv',
                  placeholder: 'CVV',
                  required: true,
                  selector: '#cvv',
                },
                {
                  tag: 'input',
                  type: 'text',
                  name: 'billing_address',
                  placeholder: 'Billing address',
                  required: true,
                  selector: '#billing',
                },
              ],
              submitSelector: '#pay',
            },
          ],
          elements: [
            {
              tag: 'button',
              type: 'submit',
              text: 'Pay now',
              href: null,
              name: null,
              placeholder: null,
              required: false,
              selector: '#pay',
              aboveFold: true,
            },
          ],
        }),
      );

      expect(result.pageType).toBe('checkout');
      expect(result.confidence).toBeGreaterThanOrEqual(0.35);
    });

    it('checkout wins over form when payment fields present', () => {
      const result = classifyPage(
        makeSnapshot({
          forms: [
            {
              selector: 'form',
              fields: [
                {
                  tag: 'input',
                  type: 'text',
                  name: 'name',
                  placeholder: 'Name',
                  required: true,
                  selector: '#name',
                },
                {
                  tag: 'input',
                  type: 'text',
                  name: 'card_number',
                  placeholder: 'Card number',
                  required: true,
                  selector: '#card',
                },
                {
                  tag: 'input',
                  type: 'text',
                  name: 'cvv',
                  placeholder: 'CVV',
                  required: true,
                  selector: '#cvv',
                },
              ],
              submitSelector: '#pay',
            },
          ],
          elements: [
            {
              tag: 'button',
              type: null,
              text: 'Place order',
              href: null,
              name: null,
              placeholder: null,
              required: false,
              selector: '#pay',
              aboveFold: true,
            },
          ],
        }),
      );

      // Checkout should win over form due to priority
      expect(result.pageType).toBe('checkout');
    });

    it('detects checkout via URL pathname when payment fields are in iframe', () => {
      // Simulates bioma.health/checkout — payment fields in Stripe iframe,
      // so forms only contain shipping/billing text fields.
      const result = classifyPage(
        makeSnapshot({
          headings: ['Checkout'],
          forms: [
            {
              selector: 'form',
              fields: [
                {
                  tag: 'input',
                  type: 'text',
                  name: 'firstname',
                  placeholder: 'First Name',
                  required: true,
                  selector: '#fname',
                },
                {
                  tag: 'input',
                  type: 'text',
                  name: 'lastname',
                  placeholder: 'Last Name',
                  required: true,
                  selector: '#lname',
                },
                {
                  tag: 'input',
                  type: 'email',
                  name: 'email',
                  placeholder: 'Email',
                  required: true,
                  selector: '#email',
                },
              ],
              submitSelector: '#submit',
            },
          ],
          elements: [
            {
              tag: 'button',
              type: 'submit',
              text: 'Submit',
              href: null,
              name: null,
              placeholder: null,
              required: false,
              selector: '#submit',
              aboveFold: true,
            },
          ],
        }),
        'https://shop.bioma.health/checkout/',
      );

      expect(result.pageType).toBe('checkout');
      expect(result.signals).toContain('checkout/payment URL');
      expect(result.signals).toContain('checkout heading');
    });

    it('detects checkout via payment URL without heading', () => {
      const result = classifyPage(
        makeSnapshot({
          headings: ['Complete your order'],
          elements: [
            {
              tag: 'button',
              type: null,
              text: 'Pay now',
              href: null,
              name: null,
              placeholder: null,
              required: false,
              selector: '#pay',
              aboveFold: true,
            },
          ],
        }),
        'https://example.com/v2/payment?code=abc123',
      );

      expect(result.pageType).toBe('checkout');
      expect(result.signals).toContain('checkout/payment URL');
    });

    it('does not false-positive on non-checkout URLs', () => {
      const result = classifyPage(
        makeSnapshot({
          headings: ['Welcome'],
          bodyText: 'A'.repeat(500),
          elements: [
            {
              tag: 'button',
              type: null,
              text: 'Get Started',
              href: null,
              name: null,
              placeholder: null,
              required: false,
              selector: '.cta',
              aboveFold: true,
            },
          ],
          links: [
            { href: '/features', text: 'Features', selector: '.feat', aboveFold: true },
            { href: '/pricing', text: 'Pricing', selector: '.price', aboveFold: true },
            { href: '/about', text: 'About', selector: '.about', aboveFold: false },
            { href: '/blog', text: 'Blog', selector: '.blog', aboveFold: false },
            { href: '/contact', text: 'Contact', selector: '.contact', aboveFold: false },
          ],
        }),
        'https://example.com/',
      );

      expect(result.pageType).not.toBe('checkout');
    });
  });

  describe('pricing detection', () => {
    it('detects a pricing page with prices and heading', () => {
      const result = classifyPage(
        makeSnapshot({
          headings: ['Pricing Plans'],
          bodyText:
            'Choose the plan that works for you. Basic $9.99/month. Pro $19.99/month. Enterprise $49.99/month.',
          elements: [
            {
              tag: 'button',
              type: null,
              text: 'Choose plan',
              href: null,
              name: null,
              placeholder: null,
              required: false,
              selector: '.plan1',
              aboveFold: true,
            },
            {
              tag: 'button',
              type: null,
              text: 'Choose plan',
              href: null,
              name: null,
              placeholder: null,
              required: false,
              selector: '.plan2',
              aboveFold: true,
            },
          ],
        }),
      );

      expect(result.pageType).toBe('pricing');
      expect(result.confidence).toBeGreaterThanOrEqual(0.4);
    });
  });

  describe('interstitial detection', () => {
    it('detects an interstitial page with few elements and dismiss button', () => {
      const result = classifyPage(
        makeSnapshot({
          bodyText: "We're preparing your results...",
          elements: [
            {
              tag: 'button',
              type: null,
              text: 'Got it',
              href: null,
              name: null,
              placeholder: null,
              required: false,
              selector: '.dismiss',
              aboveFold: true,
            },
          ],
        }),
      );

      expect(result.pageType).toBe('interstitial');
      expect(result.confidence).toBeGreaterThanOrEqual(0.5);
    });
  });

  describe('landing detection', () => {
    it('detects a landing page with CTA and long content', () => {
      const result = classifyPage(
        makeSnapshot({
          headings: ['Welcome to Our App', 'Features', 'Testimonials', 'Pricing'],
          bodyText: 'A'.repeat(500),
          elements: [
            {
              tag: 'button',
              type: null,
              text: 'Get Started',
              href: null,
              name: null,
              placeholder: null,
              required: false,
              selector: '.cta',
              aboveFold: true,
            },
            {
              tag: 'a',
              type: null,
              text: 'Learn more',
              href: '/features',
              name: null,
              placeholder: null,
              required: false,
              selector: '.learn',
              aboveFold: true,
            },
          ],
          links: [
            { href: '/features', text: 'Features', selector: '.feat', aboveFold: true },
            { href: '/pricing', text: 'Pricing', selector: '.price', aboveFold: true },
            { href: '/about', text: 'About', selector: '.about', aboveFold: false },
            { href: '/blog', text: 'Blog', selector: '.blog', aboveFold: false },
            { href: '/contact', text: 'Contact', selector: '.contact', aboveFold: false },
          ],
        }),
      );

      expect(result.pageType).toBe('landing');
      expect(result.confidence).toBeGreaterThanOrEqual(0.3);
    });
  });

  describe('unknown classification', () => {
    it('returns unknown for an empty page', () => {
      const result = classifyPage(makeSnapshot());
      expect(result.pageType).toBe('unknown');
    });
  });
});

describe('detectAuthPage', () => {
  const passwordField = {
    tag: 'input',
    type: 'password',
    name: 'password',
    placeholder: 'Password',
    required: true,
    selector: '#password',
  };

  it('detects signup from URL pathname', () => {
    expect(detectAuthPage(makeSnapshot(), 'https://x.com/signup')).toBe('signup');
    expect(detectAuthPage(makeSnapshot(), 'https://x.com/create-account')).toBe('signup');
    expect(detectAuthPage(makeSnapshot(), 'https://x.com/register')).toBe('signup');
  });

  it('detects login from URL pathname', () => {
    expect(detectAuthPage(makeSnapshot(), 'https://x.com/login')).toBe('login');
    expect(detectAuthPage(makeSnapshot(), 'https://x.com/sign-in')).toBe('login');
    expect(detectAuthPage(makeSnapshot(), 'https://x.com/account/login')).toBe('login');
  });

  it('detects signup from a password field + signup text', () => {
    const result = detectAuthPage(
      makeSnapshot({
        headings: ['Create your account'],
        forms: [{ selector: 'form', fields: [passwordField], submitSelector: '#submit' }],
        elements: [
          {
            tag: 'button',
            type: null,
            text: 'Sign up',
            href: null,
            name: null,
            placeholder: null,
            required: false,
            selector: '#submit',
            aboveFold: true,
          },
        ],
      }),
      'https://x.com/onboarding',
    );
    expect(result).toBe('signup');
  });

  it('detects login from a password field + login text', () => {
    const result = detectAuthPage(
      makeSnapshot({
        headings: ['Welcome back'],
        forms: [{ selector: 'form', fields: [passwordField], submitSelector: '#submit' }],
        elements: [
          {
            tag: 'button',
            type: null,
            text: 'Log in',
            href: null,
            name: null,
            placeholder: null,
            required: false,
            selector: '#submit',
            aboveFold: true,
          },
        ],
      }),
      'https://x.com/account',
    );
    expect(result).toBe('login');
  });

  it('returns null for an email-capture funnel step (no password field)', () => {
    const result = detectAuthPage(
      makeSnapshot({
        headings: ['Enter your email to see your results'],
        forms: [
          {
            selector: 'form',
            fields: [
              {
                tag: 'input',
                type: 'email',
                name: 'email',
                placeholder: 'Email',
                required: true,
                selector: '#email',
              },
            ],
            submitSelector: '#submit',
          },
        ],
        elements: [
          {
            tag: 'button',
            type: null,
            text: 'Get my results',
            href: null,
            name: null,
            placeholder: null,
            required: false,
            selector: '#submit',
            aboveFold: true,
          },
        ],
      }),
      'https://x.com/quiz/email',
    );
    expect(result).toBeNull();
  });

  it('returns null for a content page with a hidden nav login form (no auth heading)', () => {
    // Regression: landing/funnel pages embed a hidden login widget. A bare
    // password field must NOT be treated as a dedicated auth page, or the
    // whole crawl truncates (observed on perfectbody.me /myplan).
    const result = detectAuthPage(
      makeSnapshot({
        headings: ['Easy and Effective Weight Management App', 'Your plan is ready'],
        forms: [
          { selector: '#nav-login', fields: [passwordField], submitSelector: '#login-submit' },
        ],
        elements: [
          {
            tag: 'button',
            type: null,
            text: 'Get my plan',
            href: null,
            name: null,
            placeholder: null,
            required: false,
            selector: '#cta',
            aboveFold: true,
          },
        ],
      }),
      'https://perfectbody.me/myplan',
    );
    expect(result).toBeNull();
  });

  it('lets checkout win over account creation (guest+account checkout)', () => {
    const result = detectAuthPage(
      makeSnapshot({
        headings: ['Checkout', 'Create an account'],
        forms: [{ selector: 'form', fields: [passwordField], submitSelector: '#submit' }],
        elements: [
          {
            tag: 'button',
            type: null,
            text: 'Create account',
            href: null,
            name: null,
            placeholder: null,
            required: false,
            selector: '#submit',
            aboveFold: true,
          },
        ],
      }),
      'https://x.com/checkout',
    );
    expect(result).toBeNull();
  });
});
