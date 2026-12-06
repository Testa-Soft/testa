import { describe, expect, it } from 'vitest';
import {
  DEFAULT_LINK_CAP,
  type RawAnchor,
  selectCandidateLinks,
} from '../../../../src/workflows/funnel-crawl/ecommerce/link-collection.js';

const CUR = 'https://shop.example.com/';

describe('selectCandidateLinks', () => {
  it('keeps same-origin links and drops cross-origin ones', () => {
    const anchors: RawAnchor[] = [
      { text: 'Shoes', href: 'https://shop.example.com/c/shoes' },
      { text: 'Instagram', href: 'https://instagram.com/shop' },
      { text: 'Cart', href: 'https://shop.example.com/cart' },
    ];
    const out = selectCandidateLinks(anchors, CUR);
    expect(out.map((l) => l.text)).toEqual(['Shoes', 'Cart']);
  });

  it('drops anchors with empty/whitespace text or empty href', () => {
    const anchors: RawAnchor[] = [
      { text: '   ', href: 'https://shop.example.com/a' },
      { text: 'Real', href: 'https://shop.example.com/b' },
      { text: 'NoHref', href: '' },
    ];
    expect(selectCandidateLinks(anchors, CUR)).toEqual([
      { text: 'Real', href: 'https://shop.example.com/b' },
    ]);
  });

  it('de-duplicates by text + href ignoring the fragment', () => {
    const anchors: RawAnchor[] = [
      { text: 'Home', href: 'https://shop.example.com/' },
      { text: 'Home', href: 'https://shop.example.com/#top' },
      { text: 'Home', href: 'https://shop.example.com/' },
    ];
    expect(selectCandidateLinks(anchors, CUR)).toHaveLength(1);
  });

  it('treats different text at the same href as distinct candidates', () => {
    const anchors: RawAnchor[] = [
      { text: 'Men', href: 'https://shop.example.com/dept' },
      { text: 'Women', href: 'https://shop.example.com/dept' },
    ];
    expect(selectCandidateLinks(anchors, CUR)).toHaveLength(2);
  });

  it('collapses whitespace and caps text at 60 chars', () => {
    const long = 'a'.repeat(80);
    const anchors: RawAnchor[] = [
      { text: `  New\n  Arrivals  `, href: 'https://shop.example.com/new' },
      { text: long, href: 'https://shop.example.com/long' },
    ];
    const out = selectCandidateLinks(anchors, CUR);
    expect(out[0]!.text).toBe('New Arrivals');
    expect(out[1]!.text).toHaveLength(60);
  });

  it('caps the number of returned links, preserving first-seen order', () => {
    const anchors: RawAnchor[] = Array.from({ length: DEFAULT_LINK_CAP + 10 }, (_, i) => ({
      text: `Link ${i}`,
      href: `https://shop.example.com/p/${i}`,
    }));
    const out = selectCandidateLinks(anchors, CUR, DEFAULT_LINK_CAP);
    expect(out).toHaveLength(DEFAULT_LINK_CAP);
    expect(out[0]!.text).toBe('Link 0');
    expect(out.at(-1)!.text).toBe(`Link ${DEFAULT_LINK_CAP - 1}`);
  });

  it('respects a custom cap', () => {
    const anchors: RawAnchor[] = Array.from({ length: 10 }, (_, i) => ({
      text: `L${i}`,
      href: `https://shop.example.com/${i}`,
    }));
    expect(selectCandidateLinks(anchors, CUR, 3)).toHaveLength(3);
  });

  it('returns [] when the current URL is unparseable', () => {
    const anchors: RawAnchor[] = [{ text: 'X', href: 'https://shop.example.com/x' }];
    expect(selectCandidateLinks(anchors, 'not-a-url')).toEqual([]);
  });
});
