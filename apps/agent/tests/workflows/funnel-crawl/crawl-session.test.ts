import { describe, expect, it } from "vitest";
import { CrawlSession } from "../../../src/workflows/funnel-crawl/crawler/crawl-session.js";
import type { RawPageRecord } from "../../../src/workflows/funnel-crawl/schemas.js";

function makePageRecord(
  seq: number,
  url: string,
  overrides?: Partial<RawPageRecord>,
): RawPageRecord {
  return {
    seq,
    url,
    title: `Page ${seq}`,
    pageType: "other",
    pathString: "",
    depth: 0,
    isTerminal: false,
    reasoning: "",
    fullPageScreenshot: `/screenshots/run/pages/${seq}-x/full.jpg`,
    fullPageScreenshotAbsolutePath: "/tmp/x",
    fullPageSizeBytes: 100,
    sections: [],
    actions: [],
    capturedAt: new Date().toISOString(),
    ...overrides,
  };
}

describe("CrawlSession", () => {
  it("tracks seen content hashes independently", () => {
    const s = new CrawlSession();
    expect(s.hasSeenHash("h1")).toBe(false);
    s.markHashSeen("h1");
    expect(s.hasSeenHash("h1")).toBe(true);
    expect(s.hasSeenHash("h2")).toBe(false);
  });

  it("tracks visited URLs independently", () => {
    const s = new CrawlSession();
    expect(s.hasVisitedUrl("https://a.com")).toBe(false);
    s.markUrlVisited("https://a.com");
    expect(s.hasVisitedUrl("https://a.com")).toBe(true);
    expect(s.hasVisitedUrl("https://b.com")).toBe(false);
  });

  it("hands out monotonically increasing page sequence numbers", () => {
    const s = new CrawlSession();
    expect(s.nextPageSeq()).toBe(1);
    expect(s.nextPageSeq()).toBe(2);
    expect(s.nextPageSeq()).toBe(3);
  });

  it("collects pages in insertion order", () => {
    const s = new CrawlSession();
    const p1 = makePageRecord(1, "https://a.com");
    const p2 = makePageRecord(2, "https://b.com");
    s.addPage(p1);
    s.addPage(p2);

    const pages = s.getPages();
    expect(pages).toHaveLength(2);
    expect(pages[0]?.seq).toBe(1);
    expect(pages[1]?.seq).toBe(2);
  });

  it("isolates state across instances", () => {
    const a = new CrawlSession();
    const b = new CrawlSession();

    a.markHashSeen("h1");
    a.markUrlVisited("https://a.com");
    a.recordScreenshot("https://a.com", "hash-1");

    expect(b.hasSeenHash("h1")).toBe(false);
    expect(b.hasVisitedUrl("https://a.com")).toBe(false);
    expect(b.countScreenshotsForUrl("https://a.com")).toBe(0);
  });

  describe("per-state screenshot cap", () => {
    it("allows the same URL with different content hashes", () => {
      const s = new CrawlSession();
      const url = "https://a.com/x";

      expect(s.canScreenshot(url, "hash1")).toBe(true);
      s.recordScreenshot(url, "hash1");

      expect(s.canScreenshot(url, "hash2")).toBe(true);
      s.recordScreenshot(url, "hash2");

      expect(s.canScreenshot(url, "hash3")).toBe(true);
      s.recordScreenshot(url, "hash3");

      // Distinct-state count reflects the 3 unique hashes recorded.
      expect(s.countScreenshotsForUrl(url)).toBe(3);
    });

    it("blocks the same (url, contentHash) pair on repeat", () => {
      const s = new CrawlSession();
      const url = "https://a.com/x";
      const hash = "hash-abc";

      expect(s.canScreenshot(url, hash)).toBe(true);
      s.recordScreenshot(url, hash);

      // Same (url, hash) pair must now be blocked — we already have this state.
      expect(s.canScreenshot(url, hash)).toBe(false);
    });

    it("enforces MAX_STATES_PER_URL safety ceiling at 3", () => {
      const s = new CrawlSession();
      const url = "https://spa.example.com/";

      // Record 3 distinct content hashes for the same URL.
      for (let i = 0; i < 3; i++) {
        const hash = `hash-${i.toString().padStart(3, "0")}`;
        expect(s.canScreenshot(url, hash)).toBe(true);
        s.recordScreenshot(url, hash);
      }

      expect(s.countScreenshotsForUrl(url)).toBe(3);

      // 4th distinct hash hits the ceiling.
      expect(s.canScreenshot(url, "hash-004")).toBe(false);
    });

    it("keeps per-URL state buckets independent", () => {
      const s = new CrawlSession();
      const url1 = "https://a.com/one";
      const url2 = "https://a.com/two";
      const hash = "shared-hash";

      expect(s.canScreenshot(url1, hash)).toBe(true);
      s.recordScreenshot(url1, hash);

      // url1+hash is now blocked…
      expect(s.canScreenshot(url1, hash)).toBe(false);

      // …but url2 starts fresh even with the same hash value.
      expect(s.canScreenshot(url2, hash)).toBe(true);
      expect(s.countScreenshotsForUrl(url2)).toBe(0);
    });

    it("deduplicates repeated recordScreenshot calls for the same pair", () => {
      const s = new CrawlSession();
      const url = "https://a.com/x";

      s.recordScreenshot(url, "h1");
      s.recordScreenshot(url, "h1");
      s.recordScreenshot(url, "h1");

      // Distinct-state count — not raw call count.
      expect(s.countScreenshotsForUrl(url)).toBe(1);
    });

    it("respects a custom MAX_STATES_PER_URL constructor override", () => {
      const s = new CrawlSession(2);
      const url = "https://a.com/x";

      expect(s.canScreenshot(url, "h1")).toBe(true);
      s.recordScreenshot(url, "h1");
      expect(s.canScreenshot(url, "h2")).toBe(true);
      s.recordScreenshot(url, "h2");
      expect(s.canScreenshot(url, "h3")).toBe(false);
    });
  });

  describe("page cap (maxPages)", () => {
    it("defaults maxPages to 50", () => {
      const s = new CrawlSession();
      expect(s.maxPages).toBe(50);
    });

    it("accepts a custom maxPages via constructor", () => {
      const s = new CrawlSession(undefined, 10);
      expect(s.maxPages).toBe(10);
    });

    it("hasReachedPageCap returns false when under budget", () => {
      const s = new CrawlSession(undefined, 3);
      s.addPage(makePageRecord(1, "https://a.com"));
      s.addPage(makePageRecord(2, "https://b.com"));
      expect(s.hasReachedPageCap()).toBe(false);
    });

    it("hasReachedPageCap returns true when at budget", () => {
      const s = new CrawlSession(undefined, 2);
      s.addPage(makePageRecord(1, "https://a.com"));
      s.addPage(makePageRecord(2, "https://b.com"));
      expect(s.hasReachedPageCap()).toBe(true);
    });

    it("hasReachedPageCap goes back to false after removePage", () => {
      const s = new CrawlSession(undefined, 2);
      s.addPage(makePageRecord(1, "https://a.com"));
      s.addPage(makePageRecord(2, "https://b.com"));
      expect(s.hasReachedPageCap()).toBe(true);

      s.removePage(1);
      expect(s.hasReachedPageCap()).toBe(false);
    });
  });

  describe("terminal tracking", () => {
    it("counts terminal pages", () => {
      const s = new CrawlSession();
      s.addPage(makePageRecord(1, "https://a.com"));
      s.addPage(makePageRecord(2, "https://b.com", { isTerminal: true }));
      s.addPage(makePageRecord(3, "https://c.com"));
      s.addPage(makePageRecord(4, "https://d.com", { isTerminal: true }));

      expect(s.getStats().terminalsFound).toBe(2);
    });

    it("decrements terminal count when a terminal page is removed", () => {
      const s = new CrawlSession();
      s.addPage(makePageRecord(1, "https://a.com", { isTerminal: true }));
      s.addPage(makePageRecord(2, "https://b.com"));

      expect(s.getStats().terminalsFound).toBe(1);
      s.removePage(1);
      expect(s.getStats().terminalsFound).toBe(0);
    });

    it("does not decrement terminal count when a non-terminal is removed", () => {
      const s = new CrawlSession();
      s.addPage(makePageRecord(1, "https://a.com", { isTerminal: true }));
      s.addPage(makePageRecord(2, "https://b.com"));

      s.removePage(2);
      expect(s.getStats().terminalsFound).toBe(1);
    });
  });

  describe("getStats", () => {
    it("returns correct stats snapshot", () => {
      const s = new CrawlSession(undefined, 10);
      s.addPage(makePageRecord(1, "https://a.com"));
      s.addPage(makePageRecord(2, "https://b.com", { isTerminal: true }));
      s.addPage(makePageRecord(3, "https://c.com"));

      const stats = s.getStats();
      expect(stats).toEqual({
        pagesCaptured: 3,
        pagesRemaining: 7,
        terminalsFound: 1,
        maxPages: 10,
      });
    });

    it("pagesRemaining never goes below 0", () => {
      const s = new CrawlSession(undefined, 1);
      s.addPage(makePageRecord(1, "https://a.com"));
      s.addPage(makePageRecord(2, "https://b.com")); // over budget

      expect(s.getStats().pagesRemaining).toBe(0);
    });
  });

  describe("removePage", () => {
    it("removes a page by seq and returns it", () => {
      const s = new CrawlSession();
      s.addPage(makePageRecord(1, "https://a.com"));
      s.addPage(makePageRecord(2, "https://b.com"));
      s.addPage(makePageRecord(3, "https://c.com"));

      const removed = s.removePage(2);
      expect(removed?.seq).toBe(2);
      expect(removed?.url).toBe("https://b.com");

      const remaining = s.getPages();
      expect(remaining).toHaveLength(2);
      expect(remaining.map((p) => p.seq)).toEqual([1, 3]);
    });

    it("returns undefined for non-existent seq", () => {
      const s = new CrawlSession();
      s.addPage(makePageRecord(1, "https://a.com"));

      expect(s.removePage(99)).toBeUndefined();
      expect(s.getPages()).toHaveLength(1);
    });

    it("removal frees a budget slot for take_screenshot", () => {
      const s = new CrawlSession(undefined, 2);
      s.addPage(makePageRecord(1, "https://a.com"));
      s.addPage(makePageRecord(2, "https://b.com"));
      expect(s.hasReachedPageCap()).toBe(true);

      s.removePage(1);
      expect(s.hasReachedPageCap()).toBe(false);
      expect(s.getStats().pagesRemaining).toBe(1);
    });
  });

  describe("promoteLastPageToTerminal", () => {
    it("back-patches the last page to terminal and bumps the count", () => {
      const s = new CrawlSession();
      s.addPage(makePageRecord(1, "https://a.com/payment", { pageType: "unknown" }));
      expect(s.getStats().terminalsFound).toBe(0);

      const ok = s.promoteLastPageToTerminal(
        "https://a.com/payment",
        "PSP payment surface: js.stripe.com",
      );

      expect(ok).toBe(true);
      const last = s.getPages().at(-1)!;
      expect(last.isTerminal).toBe(true);
      expect(last.pageType).toBe("checkout");
      expect(last.reasoning).toContain("stripe");
      expect(s.getStats().terminalsFound).toBe(1);
    });

    it("does nothing when the last page URL doesn't match", () => {
      const s = new CrawlSession();
      s.addPage(makePageRecord(1, "https://a.com/quiz"));
      expect(s.promoteLastPageToTerminal("https://a.com/payment", "x")).toBe(false);
      expect(s.getPages().at(-1)!.isTerminal).toBe(false);
      expect(s.getStats().terminalsFound).toBe(0);
    });

    it("is idempotent — a second promote doesn't double-count", () => {
      const s = new CrawlSession();
      s.addPage(makePageRecord(1, "https://a.com/payment"));
      expect(s.promoteLastPageToTerminal("https://a.com/payment", "x")).toBe(true);
      expect(s.promoteLastPageToTerminal("https://a.com/payment", "x")).toBe(false);
      expect(s.getStats().terminalsFound).toBe(1);
    });

    it("returns false when there are no pages", () => {
      const s = new CrawlSession();
      expect(s.promoteLastPageToTerminal("https://a.com/payment", "x")).toBe(false);
    });
  });
});
