/**
 * Crawl area stats — computes display-category counts from classified pages.
 *
 * Pure function: no side effects, no LLM calls. Takes enriched pages (with
 * pageRole + sectionRole) and returns only categories with count > 0.
 */

import type { CrawlAreaStat } from "./types.js";

/** A page with at least the fields we need for stats computation. */
interface StatsPage {
  readonly url: string;
  readonly pageRole: string;
  readonly pageType: string;
  readonly sections: readonly {
    readonly sectionRole: string;
  }[];
}

/** A page observation with issues/opportunities for findings counting. */
interface StatsObservation {
  readonly pageUrl: string;
  readonly issues: readonly string[];
  readonly opportunities: readonly string[];
}

interface CategoryDef {
  readonly slug: string;
  readonly category: string;
  readonly matchPage: (pageRole: string, pageType: string) => boolean;
  readonly matchSection: (sectionRole: string) => boolean;
}

const CATEGORY_DEFS: readonly CategoryDef[] = [
  {
    // Home page — distinct from a marketing landing page so the user
    // sees an honest count when both are crawled (a "/" + "/v2" site
    // would otherwise show "2 landings" and the user can't tell which
    // is which).
    slug: "home",
    category: "Home Page",
    matchPage: (role) => role === "home",
    matchSection: (role) => role === "hero",
  },
  {
    slug: "landing-page",
    category: "Landing Page",
    matchPage: (role) => role === "landing",
    matchSection: () => false,
  },
  {
    slug: "quiz-forms",
    category: "Quiz & Forms",
    matchPage: (_role, pageType) => pageType === "quiz" || pageType === "form",
    matchSection: (role) => role === "form",
  },
  {
    slug: "pricing",
    category: "Pricing & Plans",
    matchPage: (role) => role === "pricing",
    matchSection: (role) => role === "pricing",
  },
  {
    slug: "checkout",
    category: "Cart & Checkout",
    matchPage: (role, pageType) => role === "checkout" || pageType === "checkout",
    matchSection: () => false,
  },
  {
    slug: "trust-proof",
    category: "Trust & Social Proof",
    matchPage: () => false,
    matchSection: (role) =>
      role === "testimonials" || role === "logos" || role === "stats",
  },
  {
    slug: "product",
    category: "Product Pages",
    matchPage: (role) =>
      role === "product" || role === "product_listing" || role === "results",
    matchSection: () => false,
  },
  {
    slug: "cta",
    category: "CTAs",
    matchPage: () => false,
    matchSection: (role) => role === "cta_banner",
  },
];

/**
 * Compute crawl area stats from classified pages.
 *
 * Each category counts:
 * - `pageCount`: pages whose pageRole/pageType matches OR that contain at least one matching section
 * - `sectionCount`: total sections across all pages that match the category's section matcher
 * - `findingsCount`: total issues + opportunities from observations for matching pages
 *
 * Returns only categories with sectionCount > 0 or pageCount > 0.
 */
export function computeCrawlAreaStats(
  pages: readonly StatsPage[],
  observations: readonly StatsObservation[] = [],
): readonly CrawlAreaStat[] {
  // Build URL → findings count map from observations
  const findingsByUrl = new Map<string, number>();
  for (const obs of observations) {
    const count = (obs.issues?.length ?? 0) + (obs.opportunities?.length ?? 0);
    if (count > 0) {
      findingsByUrl.set(obs.pageUrl, (findingsByUrl.get(obs.pageUrl) ?? 0) + count);
    }
  }

  const results: CrawlAreaStat[] = [];

  for (const def of CATEGORY_DEFS) {
    let pageCount = 0;
    let sectionCount = 0;
    let findingsCount = 0;

    for (const page of pages) {
      const pageMatches = def.matchPage(page.pageRole, page.pageType);
      let pageSectionCount = 0;

      for (const section of page.sections) {
        if (def.matchSection(section.sectionRole)) {
          pageSectionCount++;
        }
      }

      sectionCount += pageSectionCount;

      // A page counts if it directly matches OR has matching sections
      if (pageMatches || pageSectionCount > 0) {
        pageCount++;
        findingsCount += findingsByUrl.get(page.url) ?? 0;
      }
    }

    if (pageCount > 0 || sectionCount > 0) {
      results.push({
        slug: def.slug,
        category: def.category,
        sectionCount,
        pageCount,
        findingsCount,
      });
    }
  }

  return results;
}
