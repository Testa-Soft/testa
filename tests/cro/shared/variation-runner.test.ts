import { describe, expect, it, vi, beforeEach } from "vitest";
import type { SectionMatch } from "../../../src/cro/shared/section-matcher.js";

const mocks = vi.hoisted(() => {
  const writeVariation = vi.fn();
  const writeManifest = vi.fn();
  const init = vi.fn();
  return {
    loadSectionScreenshot: vi.fn(),
    generateVariation: vi.fn(),
    storeInit: init,
    storeWriteVariation: writeVariation,
    storeWriteManifest: writeManifest,
  };
});

vi.mock("../../../src/cro/shared/screenshot-loader.js", () => ({
  loadSectionScreenshot: mocks.loadSectionScreenshot,
}));

vi.mock("../../../src/workflows/variation-generator/gemini.js", () => ({
  generateVariation: mocks.generateVariation,
  DEFAULT_VARIATION_MODEL: "test-model",
}));

vi.mock(
  "../../../src/workflows/variation-generator/storage/variation-store.js",
  () => ({
    VariationStore: class MockVariationStore {
      constructor(_runId: string) {}
      init = mocks.storeInit;
      writeVariation = mocks.storeWriteVariation;
      writeManifest = mocks.storeWriteManifest;
    },
    VARIATION_ROOT: "/tmp/variations",
    VARIATION_URL_PREFIX: "/variations",
  }),
);

import { generateVariationsForMatches } from "../../../src/cro/shared/variation-runner.js";

function makeMatch(overrides: Partial<SectionMatch> = {}): SectionMatch {
  return {
    testSlug: "hero-cta-test",
    hypothesis: "Making the CTA bigger will increase clicks",
    sectionEntry: {
      semanticSlug: "home/hero__main-cta",
      runId: "test-run",
      pageSeq: 1,
      pageRole: "home",
      pageUrl: "https://example.com",
      sectionSeq: 1,
      sectionRole: "hero",
      hook: "main-cta",
      label: "Hero CTA",
      headingText: "Get Started",
      bounds: { x: 0, y: 0, width: 1440, height: 600 },
      screenshotPath:
        "/screenshots/test-run/pages/001-home/sections/001-hero.jpg",
      screenshotAbsolutePath:
        "/tmp/test-run/pages/001-home/sections/001-hero.jpg",
      sizeBytes: 2000,
      classifiedBy: "haiku",
    },
    score: 10,
    ...overrides,
  };
}

const fakeAi = {} as import("@google/genai").GoogleGenAI;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.storeInit.mockResolvedValue(undefined);
});

describe("generateVariationsForMatches", () => {
  it("returns empty array for empty matches", async () => {
    const result = await generateVariationsForMatches(fakeAi, [], "run-1");
    expect(result).toEqual([]);
  });

  it("generates variation for a single match", async () => {
    mocks.loadSectionScreenshot.mockResolvedValueOnce({
      inlineData: { mimeType: "image/jpeg", data: "base64data" },
    });
    mocks.generateVariation.mockResolvedValueOnce({
      hypothesis: "Making the CTA bigger will increase clicks",
      imageBase64: "generated-image-base64",
    });
    mocks.storeWriteVariation.mockResolvedValueOnce({
      absolutePath: "/tmp/variations/run-1/001-hero-cta-test.png",
      relativePath: "001-hero-cta-test.png",
      apiPath: "/variations/run-1/001-hero-cta-test.png",
      sizeBytes: 1000,
    });
    mocks.storeWriteManifest.mockResolvedValueOnce({
      absolutePath: "/tmp/variations/run-1/manifest.json",
      relativePath: "manifest.json",
      apiPath: "/variations/run-1/manifest.json",
      sizeBytes: 200,
    });

    const result = await generateVariationsForMatches(
      fakeAi,
      [makeMatch()],
      "run-1",
    );

    expect(result).toHaveLength(1);
    expect(result[0]).toEqual({
      testSlug: "hero-cta-test",
      sectionSlug: "home/hero__main-cta",
      variationUrl: "/variations/run-1/001-hero-cta-test.png",
      hypothesis: "Making the CTA bigger will increase clicks",
    });
    expect(mocks.storeWriteManifest).toHaveBeenCalledOnce();
  });

  it("produces full absolute URLs when appUrl is provided", async () => {
    mocks.loadSectionScreenshot.mockResolvedValueOnce({
      inlineData: { mimeType: "image/jpeg", data: "base64data" },
    });
    mocks.generateVariation.mockResolvedValueOnce({
      hypothesis: "Making the CTA bigger will increase clicks",
      imageBase64: "generated-image-base64",
    });
    mocks.storeWriteVariation.mockResolvedValueOnce({
      absolutePath: "/tmp/variations/run-1/001-hero-cta-test.png",
      relativePath: "001-hero-cta-test.png",
      apiPath: "/variations/run-1/001-hero-cta-test.png",
      sizeBytes: 1000,
    });
    mocks.storeWriteManifest.mockResolvedValueOnce({
      absolutePath: "/tmp/variations/run-1/manifest.json",
      relativePath: "manifest.json",
      apiPath: "/variations/run-1/manifest.json",
      sizeBytes: 200,
    });

    const result = await generateVariationsForMatches(
      fakeAi,
      [makeMatch()],
      "run-1",
      "https://testa.example.com",
    );

    expect(result).toHaveLength(1);
    expect(result[0]!.variationUrl).toBe(
      "https://testa.example.com/variations/run-1/001-hero-cta-test.png",
    );
  });

  it("continues on individual match failure", async () => {
    const consoleSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});

    // First match: fails at screenshot loading
    mocks.loadSectionScreenshot.mockRejectedValueOnce(
      new Error("File not found"),
    );

    // Second match: succeeds
    mocks.loadSectionScreenshot.mockResolvedValueOnce({
      inlineData: { mimeType: "image/jpeg", data: "base64data" },
    });
    mocks.generateVariation.mockResolvedValueOnce({
      hypothesis: "Pricing test",
      imageBase64: "generated-base64",
    });
    mocks.storeWriteVariation.mockResolvedValueOnce({
      absolutePath: "/tmp/variations/run-1/002-pricing-test.png",
      relativePath: "002-pricing-test.png",
      apiPath: "/variations/run-1/002-pricing-test.png",
      sizeBytes: 1200,
    });
    mocks.storeWriteManifest.mockResolvedValueOnce({
      absolutePath: "/tmp/variations/run-1/manifest.json",
      relativePath: "manifest.json",
      apiPath: "/variations/run-1/manifest.json",
      sizeBytes: 200,
    });

    const matches = [
      makeMatch({ testSlug: "failing-test" }),
      makeMatch({
        testSlug: "pricing-test",
        hypothesis: "Pricing test",
        sectionEntry: {
          ...makeMatch().sectionEntry,
          semanticSlug: "pricing/plans__pricing-table",
        },
      }),
    ];

    const result = await generateVariationsForMatches(
      fakeAi,
      matches,
      "run-1",
    );

    expect(result).toHaveLength(1);
    expect(result[0]!.testSlug).toBe("pricing-test");
    expect(consoleSpy).toHaveBeenCalledWith(
      expect.stringContaining("FAILED for test"),
      expect.any(String),
    );

    consoleSpy.mockRestore();
  });
});
