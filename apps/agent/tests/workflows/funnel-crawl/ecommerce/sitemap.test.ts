import { describe, expect, it } from 'vitest';
import {
  type SitemapUrlEntry,
  classifyUrlType,
  clusterUrls,
  extractSitemapUrlsFromRobots,
  pathTemplate,
} from '../../../../src/workflows/funnel-crawl/ecommerce/sitemap.js';

describe('extractSitemapUrlsFromRobots', () => {
  it('extracts all Sitemap directives, case-insensitively, ignoring comments', () => {
    const robots = [
      'User-agent: *',
      'Disallow: /admin',
      '# sitemaps below',
      'Sitemap: https://x.com/sitemap-a.xml',
      'sitemap:   https://x.com/sitemap-b.xml  ',
      'SITEMAP: https://x.com/sitemap-a.xml', // duplicate
    ].join('\n');
    expect(extractSitemapUrlsFromRobots(robots, 'https://x.com/')).toEqual([
      'https://x.com/sitemap-a.xml',
      'https://x.com/sitemap-b.xml',
    ]);
  });

  it('resolves relative sitemap paths against the base URL', () => {
    expect(extractSitemapUrlsFromRobots('Sitemap: /sm/index.xml', 'https://x.com/')).toEqual([
      'https://x.com/sm/index.xml',
    ]);
  });

  it('returns [] when there are no Sitemap directives', () => {
    expect(extractSitemapUrlsFromRobots('User-agent: *\nDisallow:', 'https://x.com/')).toEqual([]);
  });
});

describe('classifyUrlType', () => {
  it('prefers the source-sitemap name over the URL path', () => {
    expect(classifyUrlType('https://n.com/t/foo', 'sitemap-v2-pdp-en-us.xml')).toBe('product');
    expect(classifyUrlType('https://n.com/w/bar', 'sitemap-v2-gridwall-en-us.xml')).toBe(
      'category',
    );
    expect(classifyUrlType('https://a.com/x', 'sitemap-category-1.txt')).toBe('category');
    expect(classifyUrlType('https://a.com/x', 'sitemap-brand-1.txt')).toBe('brand');
  });

  it('falls back to URL path keywords when no source name', () => {
    expect(classifyUrlType('https://s.com/checkout')).toBe('checkout');
    expect(classifyUrlType('https://s.com/cart')).toBe('cart');
    expect(classifyUrlType('https://s.com/products/widget')).toBe('product');
    expect(classifyUrlType('https://s.com/collections/shoes')).toBe('category');
    expect(classifyUrlType('https://s.com/blog/post-1')).toBe('content');
  });

  it('classifies the root path as home and unparseable as other', () => {
    expect(classifyUrlType('https://s.com/')).toBe('home');
    expect(classifyUrlType('not-a-url')).toBe('other');
    expect(classifyUrlType('https://s.com/random-slug')).toBe('other');
  });
});

describe('pathTemplate', () => {
  it('collapses a variable last segment to {slug}', () => {
    expect(pathTemplate('https://n.com/t/air-force-1-shoes')).toBe('/t/{slug}');
    expect(pathTemplate('https://n.com/w/mens-shoes-abc')).toBe('/w/{slug}');
  });
  it('keeps short structural last segments', () => {
    expect(pathTemplate('https://n.com/w')).toBe('/w');
  });
  it('maps root to /', () => {
    expect(pathTemplate('https://n.com/')).toBe('/');
  });
});

describe('clusterUrls', () => {
  it('collapses thousands of product URLs into a single typed cluster', () => {
    const entries: SitemapUrlEntry[] = Array.from({ length: 5000 }, (_, i) => ({
      url: `https://n.com/t/product-${i}`,
      source: 'sitemap-v2-pdp-en-us.xml',
    }));
    const clusters = clusterUrls(entries);
    expect(clusters).toHaveLength(1);
    expect(clusters[0]!.type).toBe('product');
    expect(clusters[0]!.template).toBe('/t/{slug}');
    expect(clusters[0]!.count).toBe(5000);
    expect(clusters[0]!.examples).toHaveLength(2);
  });

  it('separates distinct types and sorts by descending count', () => {
    const entries: SitemapUrlEntry[] = [
      { url: 'https://s.com/products/blue-widget-100', source: 'products.xml' },
      { url: 'https://s.com/products/red-widget-200', source: 'products.xml' },
      { url: 'https://s.com/products/green-widget-300', source: 'products.xml' },
      { url: 'https://s.com/collections/summer-sale', source: 'categories.xml' },
      { url: 'https://s.com/checkout' },
    ];
    const clusters = clusterUrls(entries);
    expect(clusters[0]!.type).toBe('product');
    expect(clusters[0]!.count).toBe(3);
    expect(clusters.map((c) => c.type).sort()).toEqual(['category', 'checkout', 'product']);
  });
});
