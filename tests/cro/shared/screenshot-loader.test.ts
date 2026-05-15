import { describe, expect, it, vi, beforeEach } from "vitest";
import { promises as fs } from "node:fs";
import {
  loadCrawlScreenshots,
  loadSectionScreenshot,
  selectScreenshotPaths,
} from "../../../src/cro/shared/screenshot-loader.js";
import type { PageRecord } from "../../../src/workflows/funnel-crawl/schemas.js";

vi.mock("node:fs", () => ({
  promises: {
    readFile: vi.fn(),
  },
}));

const mockReadFile = vi.mocked(fs.readFile);

// Minimal valid manifest matching FunnelCrawlOutputSchema
function makeManifest(overrides: Record<string, unknown> = {}) {
  return {
    runId: "test-run",
    startUrl: "https://example.com",
    manifestUrl: "/screenshots/test-run/manifest.json",
    manifestAbsolutePath: "/tmp/screenshots/test-run/manifest.json",
    pageCount: 1,
    sectionCount: 1,
    pages: [
      {
        seq: 1,
        url: "https://example.com",
        title: "Example",
        pageType: "landing",
        pageRole: "home",
        pathString: "/",
        depth: 0,
        isTerminal: false,
        reasoning: "test",
        fullPageScreenshot: "/screenshots/test-run/pages/001-home/full.jpg",
        fullPageScreenshotAbsolutePath:
          "/tmp/screenshots/test-run/pages/001-home/full.jpg",
        fullPageSizeBytes: 5000,
        sections: [
          {
            seq: 1,
            slug: "hero",
            label: "Hero Section",
            tag: "section",
            role: "hero",
            headingText: "Welcome",
            bounds: { x: 0, y: 0, width: 1440, height: 600 },
            elementCount: 10,
            screenshotPath:
              "/screenshots/test-run/pages/001-home/sections/001-hero.jpg",
            screenshotAbsolutePath:
              "/tmp/screenshots/test-run/pages/001-home/sections/001-hero.jpg",
            sizeBytes: 2000,
            sectionRole: "hero",
            hook: "welcome-cta",
            semanticSlug: "home/hero__welcome-cta",
            classifiedBy: "haiku",
          },
        ],
        actions: [],
        capturedAt: "2025-01-01T00:00:00.000Z",
        classifiedBy: "haiku",
      },
    ],
    sectionIndex: {
      "home/hero__welcome-cta": {
        semanticSlug: "home/hero__welcome-cta",
        runId: "test-run",
        pageSeq: 1,
        pageRole: "home",
        pageUrl: "https://example.com",
        sectionSeq: 1,
        sectionRole: "hero",
        hook: "welcome-cta",
        label: "Hero Section",
        headingText: "Welcome",
        bounds: { x: 0, y: 0, width: 1440, height: 600 },
        screenshotPath:
          "/screenshots/test-run/pages/001-home/sections/001-hero.jpg",
        screenshotAbsolutePath:
          "/tmp/screenshots/test-run/pages/001-home/sections/001-hero.jpg",
        sizeBytes: 2000,
        classifiedBy: "haiku",
      },
    },
    classificationStats: {
      haikuOk: 1,
      haikuPartial: 0,
      fallback: 0,
      collisionsResolved: 0,
    },
    durationMs: 5000,
    ...overrides,
  };
}

const FAKE_JPEG = Buffer.from("fake-jpeg-data");

beforeEach(() => {
  vi.resetAllMocks();
});

describe("loadCrawlScreenshots", () => {
  it("returns null when manifest does not exist", async () => {
    mockReadFile.mockRejectedValueOnce(new Error("ENOENT"));
    const result = await loadCrawlScreenshots("nonexistent-run");
    expect(result).toBeNull();
  });

  it("loads manifest and full-page screenshots", async () => {
    const manifest = makeManifest();
    // First call: read manifest.json
    mockReadFile.mockResolvedValueOnce(JSON.stringify(manifest) as never);
    // Second call: read full-page screenshot
    mockReadFile.mockResolvedValueOnce(FAKE_JPEG as never);

    const result = await loadCrawlScreenshots("test-run");
    expect(result).not.toBeNull();
    expect(result!.manifest.runId).toBe("test-run");
    expect(result!.fullPageImageParts).toHaveLength(1);
    expect(result!.fullPageImageParts[0]!.inlineData.mimeType).toBe(
      "image/jpeg",
    );
    expect(result!.fullPageImageParts[0]!.inlineData.data).toBe(
      FAKE_JPEG.toString("base64"),
    );
  });

  it("loads multiple pages", async () => {
    const manifest = makeManifest({
      pageCount: 2,
      pages: [
        {
          seq: 1,
          url: "https://example.com",
          title: "Page 1",
          pageType: "landing",
          pageRole: "home",
          pathString: "/",
          depth: 0,
          isTerminal: false,
          reasoning: "test",
          fullPageScreenshot: "/screenshots/test-run/pages/001-home/full.jpg",
          fullPageScreenshotAbsolutePath:
            "/tmp/screenshots/test-run/pages/001-home/full.jpg",
          fullPageSizeBytes: 5000,
          sections: [],
          actions: [],
          capturedAt: "2025-01-01T00:00:00.000Z",
          classifiedBy: "haiku",
        },
        {
          seq: 2,
          url: "https://example.com/pricing",
          title: "Page 2",
          pageType: "landing",
          pageRole: "pricing",
          pathString: "/pricing",
          depth: 1,
          isTerminal: false,
          reasoning: "test",
          fullPageScreenshot:
            "/screenshots/test-run/pages/002-pricing/full.jpg",
          fullPageScreenshotAbsolutePath:
            "/tmp/screenshots/test-run/pages/002-pricing/full.jpg",
          fullPageSizeBytes: 6000,
          sections: [],
          actions: [],
          capturedAt: "2025-01-01T00:00:01.000Z",
          classifiedBy: "haiku",
        },
      ],
    });

    mockReadFile.mockResolvedValueOnce(JSON.stringify(manifest) as never);
    mockReadFile.mockResolvedValueOnce(FAKE_JPEG as never);
    mockReadFile.mockResolvedValueOnce(FAKE_JPEG as never);

    const result = await loadCrawlScreenshots("test-run");
    expect(result!.fullPageImageParts).toHaveLength(2);
  });
});

describe("loadSectionScreenshot", () => {
  it("loads a single screenshot as ImagePart", async () => {
    mockReadFile.mockResolvedValueOnce(FAKE_JPEG as never);
    const part = await loadSectionScreenshot("/tmp/some-section.jpg");
    expect(part.inlineData.mimeType).toBe("image/jpeg");
    expect(part.inlineData.data).toBe(FAKE_JPEG.toString("base64"));
  });

  it("detects PNG mime type", async () => {
    const fakePng = Buffer.from("fake-png");
    mockReadFile.mockResolvedValueOnce(fakePng as never);
    const part = await loadSectionScreenshot("/tmp/section.png");
    expect(part.inlineData.mimeType).toBe("image/png");
  });
});

describe("selectScreenshotPaths (synthesis image selection)", () => {
  // Pure path selector — tests the ranking + round-robin without touching disk.

  function makePage(seq: number, role: string, sectionRoles: string[]): PageRecord {
    return {
      seq,
      url: `https://example.com/p${seq}`,
      title: `Page ${seq}`,
      pageType: "landing",
      pageRole: role,
      pathString: `/p${seq}`,
      depth: 0,
      isTerminal: false,
      reasoning: "",
      fullPageScreenshot: `/run/pages/${seq}-${role}/full.jpg`,
      fullPageScreenshotAbsolutePath: `/abs/run/pages/${seq}-${role}/full.jpg`,
      fullPageSizeBytes: 1000,
      sections: sectionRoles.map((sr, i) => ({
        seq: i + 1,
        slug: sr,
        label: sr,
        tag: "section",
        role: sr,
        bounds: { x: 0, y: 0, width: 1, height: 1 },
        elementCount: 0,
        screenshotPath: `/run/pages/${seq}-${role}/sections/${i + 1}-${sr}.jpg`,
        screenshotAbsolutePath: `/abs/run/pages/${seq}-${role}/sections/${i + 1}-${sr}.jpg`,
        sizeBytes: 100,
        sectionRole: sr,
        hook: sr,
        semanticSlug: `${role}/${sr}__${sr}`,
        classifiedBy: "haiku",
      })),
      actions: [],
      capturedAt: "2026-01-01T00:00:00.000Z",
      classifiedBy: "haiku",
    };
  }

  it("returns empty array when no pages provided", () => {
    expect(selectScreenshotPaths([], { maxImages: 10, sectionsPerPage: 3 })).toEqual([]);
  });

  it("includes every full-page screenshot first", () => {
    const pages = [
      makePage(1, "home", []),
      makePage(2, "pricing", []),
      makePage(3, "checkout", []),
    ];
    const out = selectScreenshotPaths(pages, { maxImages: 10, sectionsPerPage: 0 });
    expect(out).toEqual([
      "/abs/run/pages/1-home/full.jpg",
      "/abs/run/pages/2-pricing/full.jpg",
      "/abs/run/pages/3-checkout/full.jpg",
    ]);
  });

  it("ranks sections by priority — hero/cta/pricing first, footer last", () => {
    const pages = [makePage(1, "home", ["footer", "content", "hero", "pricing", "cta"])];
    const out = selectScreenshotPaths(pages, { maxImages: 4, sectionsPerPage: 3 });
    // 1 full-page + 3 highest-priority sections (hero, cta, pricing)
    expect(out[0]).toContain("full.jpg");
    expect(out.slice(1)).toEqual([
      expect.stringContaining("3-hero.jpg"),
      expect.stringContaining("5-cta.jpg"),
      expect.stringContaining("4-pricing.jpg"),
    ]);
  });

  it("round-robins sections across pages so every page gets one before any gets two", () => {
    const pages = [
      makePage(1, "home", ["hero", "footer", "cta"]),
      makePage(2, "pricing", ["pricing", "footer"]),
    ];
    const out = selectScreenshotPaths(pages, { maxImages: 6, sectionsPerPage: 3 });
    // First two entries: both full-pages.
    expect(out[0]).toContain("1-home/full.jpg");
    expect(out[1]).toContain("2-pricing/full.jpg");
    // Then round-robin: page 1's hero, page 2's pricing, page 1's cta, page 2's footer.
    expect(out[2]).toContain("1-home/sections/1-hero.jpg");
    expect(out[3]).toContain("2-pricing/sections/1-pricing.jpg");
  });

  it("respects maxImages cap even with abundant sections", () => {
    const pages = [
      makePage(1, "home", ["hero", "cta", "pricing", "form", "footer"]),
      makePage(2, "pricing", ["hero", "cta", "pricing", "form", "footer"]),
    ];
    const out = selectScreenshotPaths(pages, { maxImages: 3, sectionsPerPage: 3 });
    expect(out).toHaveLength(3);
    // First 2 are full-pages, then 1 section from the higher-priority page slot.
    expect(out[0]).toContain("full.jpg");
    expect(out[1]).toContain("full.jpg");
  });

  it("returns empty when maxImages is zero", () => {
    const pages = [makePage(1, "home", ["hero"])];
    expect(selectScreenshotPaths(pages, { maxImages: 0, sectionsPerPage: 3 })).toEqual([]);
  });
});
