/**
 * Sitemap intelligence for the ecommerce planner (pure logic).
 *
 * The planner's job: turn a site's sitemap(s) into a SMALL, representative
 * crawl plan — one URL per distinct page type — without ever enumerating the
 * (often thousands of) product URLs. This module holds the deterministic,
 * unit-testable core:
 *   - discover sitemap URLs from robots.txt (NOT `/sitemap.xml` — that 404s on
 *     anodas/aboutyou/nike; the real locations live in robots.txt),
 *   - infer a page TYPE for a URL from the child-sitemap name + URL path,
 *   - cluster many URLs into `{type, template, count, examples}` groups so a
 *     downstream LLM roundtrip sees a compact digest, never the raw firehose.
 *
 * Network fetching (redirects, gzip `.gz`, XML vs `.txt` bodies, index
 * recursion) lives in a separate thin fetcher; kept out of here so this stays
 * pure and testable.
 */

export type SitemapPageType =
  | "product"
  | "category"
  | "cart"
  | "checkout"
  | "brand"
  | "content"
  | "home"
  | "other";

export interface SitemapUrlEntry {
  readonly url: string;
  /** Name of the child sitemap this URL came from, if known (a strong type hint). */
  readonly source?: string;
}

export interface UrlCluster {
  readonly type: SitemapPageType;
  /** Path template with the variable last segment collapsed, e.g. `/t/{slug}`. */
  readonly template: string;
  readonly count: number;
  /** A couple of concrete example URLs from this cluster. */
  readonly examples: readonly string[];
}

// ─── robots.txt → sitemap URLs ───

/**
 * Extract `Sitemap:` directives from a robots.txt body. Case-insensitive,
 * tolerant of whitespace. Relative values are resolved against `baseUrl`.
 */
export function extractSitemapUrlsFromRobots(
  robotsTxt: string,
  baseUrl: string,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const rawLine of robotsTxt.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^sitemap\s*:\s*(.+)$/i.exec(line);
    if (!m) continue;
    const value = m[1]!.trim();
    let abs: string;
    try {
      abs = new URL(value, baseUrl).href;
    } catch {
      continue;
    }
    if (!seen.has(abs)) {
      seen.add(abs);
      out.push(abs);
    }
  }
  return out;
}

// ─── type inference ───

const TYPE_PATTERNS: ReadonlyArray<readonly [SitemapPageType, RegExp]> = [
  // Order matters: checkout/cart before the broad category/product patterns.
  ["checkout", /checkout|\bkasse\b|atsiskaityti|\bpayment\b/i],
  ["cart", /\bcart\b|krepselis|krepšelis|warenkorb|\bbasket\b|\bbag\b/i],
  ["brand", /\bbrands?\b|prekes-zenklas|prekiu-zenklai|\bmarke\b/i],
  ["product", /\bpdp\b|\bproducts?\b|\bprekes?\b|\bproduct\b|\bprodukt/i],
  [
    "category",
    /gridwall|\bcategor|categories|collections?|\bcatalog|katalog|kategorij|\bgridwall\b|\bshop\b|sortiment/i,
  ],
  ["content", /\barticle|\bblog\b|\bnews\b|\bhelp\b|guide|\bstory\b|magazine|lookbook/i],
];

/**
 * Infer a page type from an optional source-sitemap name plus the URL path.
 * The sitemap name (when present) wins — it's a curated, high-signal label
 * (nike `sitemap-v2-pdp-*`, aboutyou `sitemap-category-*`). Falls back to
 * path keywords, then `other`.
 */
export function classifyUrlType(url: string, source?: string): SitemapPageType {
  const hay = source ?? "";
  for (const [type, re] of TYPE_PATTERNS) {
    if (hay && re.test(hay)) return type;
  }
  let path: string;
  try {
    const u = new URL(url);
    path = u.pathname;
    if (path === "/" || path === "") return "home";
  } catch {
    return "other";
  }
  for (const [type, re] of TYPE_PATTERNS) {
    if (re.test(path)) return type;
  }
  return "other";
}

// ─── clustering ───

/**
 * Collapse the last non-empty path segment into `{slug}` so that
 * `/t/air-force-1` and `/t/blazer-mid` share the template `/t/{slug}`.
 * Segments that look like pure structure (short, no digits) are kept.
 */
export function pathTemplate(url: string): string {
  let path: string;
  try {
    path = new URL(url).pathname;
  } catch {
    return url;
  }
  const segs = path.split("/").filter((s) => s.length > 0);
  if (segs.length === 0) return "/";
  const looksVariable = (s: string): boolean =>
    s.length > 12 || /\d/.test(s) || s.includes("-");
  const mapped = segs.map((s, i) =>
    i === segs.length - 1 && looksVariable(s) ? "{slug}" : s,
  );
  return "/" + mapped.join("/");
}

/**
 * Cluster URLs into `{type, template, count, examples}` groups, sorted by
 * descending count. `maxExamples` example URLs are kept per cluster. This is
 * the compact digest handed to the LLM filter — bounded regardless of whether
 * the sitemap held 5 URLs or 25,000.
 */
export function clusterUrls(
  entries: readonly SitemapUrlEntry[],
  maxExamples = 2,
): UrlCluster[] {
  interface Acc {
    type: SitemapPageType;
    template: string;
    count: number;
    examples: string[];
  }
  const groups = new Map<string, Acc>();
  for (const e of entries) {
    const type = classifyUrlType(e.url, e.source);
    const template = pathTemplate(e.url);
    const key = `${type}::${template}`;
    let g = groups.get(key);
    if (!g) {
      g = { type, template, count: 0, examples: [] };
      groups.set(key, g);
    }
    g.count += 1;
    if (g.examples.length < maxExamples) g.examples.push(e.url);
  }
  return [...groups.values()]
    .sort((a, b) => b.count - a.count)
    .map((g) => ({ type: g.type, template: g.template, count: g.count, examples: g.examples }));
}
