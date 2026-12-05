import { describe, expect, it } from "vitest";
import { computeCrawlAreaStats } from "../../../src/cro/shared/crawl-area-stats.js";

interface MakePageOpts {
  url: string;
  pageRole?: string;
  pageType?: string;
  sectionRoles?: readonly string[];
}

function makePage(opts: MakePageOpts) {
  return {
    url: opts.url,
    pageRole: opts.pageRole ?? "other",
    pageType: opts.pageType ?? "other",
    sections: (opts.sectionRoles ?? []).map((sectionRole) => ({ sectionRole })),
  };
}

function makeObs(pageUrl: string, issues: number, opportunities: number) {
  return {
    pageUrl,
    issues: Array(issues).fill("issue"),
    opportunities: Array(opportunities).fill("opp"),
  };
}

describe("computeCrawlAreaStats", () => {
  it("splits home and landing-page into distinct slugs", () => {
    const pages = [
      makePage({ url: "https://x.com/", pageRole: "home", sectionRoles: ["hero"] }),
      makePage({ url: "https://x.com/v2", pageRole: "landing" }),
    ];
    const stats = computeCrawlAreaStats(pages);

    const home = stats.find((s) => s.slug === "home");
    const landing = stats.find((s) => s.slug === "landing-page");

    expect(home).toBeDefined();
    expect(home?.pageCount).toBe(1);
    expect(home?.category).toBe("Home Page");

    expect(landing).toBeDefined();
    expect(landing?.pageCount).toBe(1);
    expect(landing?.category).toBe("Landing Page");

    // No legacy "landing-hero" merged slug should appear.
    expect(stats.find((s) => s.slug === "landing-hero")).toBeUndefined();
  });

  it("counts findings on the right category by URL match", () => {
    const pages = [
      makePage({ url: "https://x.com/", pageRole: "home", sectionRoles: ["hero"] }),
      makePage({ url: "https://x.com/checkout", pageRole: "checkout" }),
    ];
    const observations = [
      makeObs("https://x.com/", 3, 2),
      makeObs("https://x.com/checkout", 5, 1),
    ];
    const stats = computeCrawlAreaStats(pages, observations);

    expect(stats.find((s) => s.slug === "home")?.findingsCount).toBe(5);
    expect(stats.find((s) => s.slug === "checkout")?.findingsCount).toBe(6);
  });

  it("filters out categories with zero pages and zero sections", () => {
    const pages = [
      makePage({ url: "https://x.com/", pageRole: "home", sectionRoles: ["hero"] }),
    ];
    const stats = computeCrawlAreaStats(pages);

    expect(stats.every((s) => s.pageCount > 0 || s.sectionCount > 0)).toBe(true);
    // Categories that don't apply to a single home page shouldn't show up.
    expect(stats.find((s) => s.slug === "checkout")).toBeUndefined();
    expect(stats.find((s) => s.slug === "pricing")).toBeUndefined();
  });

  it("counts pages that match via section role even if pageRole doesn't match", () => {
    // A "home" page that contains testimonials should also bump trust-proof.
    const pages = [
      makePage({
        url: "https://x.com/",
        pageRole: "home",
        sectionRoles: ["hero", "testimonials"],
      }),
    ];
    const stats = computeCrawlAreaStats(pages);
    const trust = stats.find((s) => s.slug === "trust-proof");
    expect(trust).toBeDefined();
    expect(trust?.sectionCount).toBe(1);
    expect(trust?.pageCount).toBe(1);
  });
});
