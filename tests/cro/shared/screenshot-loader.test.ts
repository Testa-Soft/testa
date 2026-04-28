import { describe, expect, it, vi, beforeEach } from "vitest";
import { promises as fs } from "node:fs";
import {
  loadCrawlScreenshots,
  loadSectionScreenshot,
} from "../../../src/cro/shared/screenshot-loader.js";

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
