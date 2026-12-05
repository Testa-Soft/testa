import { describe, it, expect } from "vitest";
import {
  assertSafeRunId,
  labelToSlug,
  safeSlug,
  seqPrefix,
  seqSlug,
  urlToSlug,
} from "../../../src/workflows/funnel-crawl/storage/slug.js";

describe("slug helpers", () => {
  describe("safeSlug", () => {
    it("lowercases and replaces non-alphanumeric with underscores", () => {
      expect(safeSlug("Hello, World!", "fallback")).toBe("hello_world");
    });

    it("collapses multiple separators into a single underscore", () => {
      expect(safeSlug("foo   bar -- baz", "fallback")).toBe("foo_bar_baz");
    });

    it("strips leading and trailing underscores", () => {
      expect(safeSlug("  ***hello***  ", "fallback")).toBe("hello");
    });

    it("falls back when sanitization yields empty", () => {
      expect(safeSlug("???", "page")).toBe("page");
      expect(safeSlug("", "page")).toBe("page");
    });

    it("caps length at maxLen", () => {
      const long = "a".repeat(200);
      expect(safeSlug(long, "page", 20)).toHaveLength(20);
    });

    it("produces only [a-z0-9_-] characters", () => {
      const out = safeSlug("Ünïcödé — 漢字 123!", "page");
      expect(out).toMatch(/^[a-z0-9_-]+$/);
    });
  });

  describe("urlToSlug", () => {
    it("returns 'home' for the root path", () => {
      expect(urlToSlug("https://example.com/")).toBe("home");
      expect(urlToSlug("https://example.com")).toBe("home");
    });

    it("derives a readable slug from the pathname", () => {
      expect(urlToSlug("https://example.com/quiz/step-1")).toBe("quiz_step_1");
    });

    it("includes query parameters", () => {
      expect(urlToSlug("https://example.com/pricing?plan=pro")).toBe(
        "pricing_plan_pro",
      );
    });

    it("falls back to 'page' for invalid URLs", () => {
      expect(urlToSlug("not a url")).toBe("not_a_url");
    });

    it("caps length", () => {
      const longPath = "a".repeat(200);
      expect(urlToSlug(`https://example.com/${longPath}`, 30).length).toBeLessThanOrEqual(30);
    });
  });

  describe("labelToSlug", () => {
    it("derives a slug from a label", () => {
      expect(labelToSlug("Pricing & Plans")).toBe("pricing_plans");
    });

    it("falls back to 'section' for empty/invalid labels", () => {
      expect(labelToSlug("")).toBe("section");
      expect(labelToSlug("???")).toBe("section");
    });
  });

  describe("seqPrefix / seqSlug", () => {
    it("zero-pads sequence numbers", () => {
      expect(seqPrefix(1)).toBe("001");
      expect(seqPrefix(42)).toBe("042");
      expect(seqPrefix(1000)).toBe("1000"); // not truncated
    });

    it("combines seq + slug", () => {
      expect(seqSlug(3, "hero")).toBe("003-hero");
    });
  });

  describe("assertSafeRunId", () => {
    it("accepts valid run IDs", () => {
      expect(() => assertSafeRunId("run-abc123")).not.toThrow();
      expect(() => assertSafeRunId("run.1")).not.toThrow();
      expect(() =>
        assertSafeRunId("a1b2c3d4-e5f6-7890-abcd-ef1234567890"),
      ).not.toThrow();
    });

    it("rejects path traversal attempts", () => {
      expect(() => assertSafeRunId("../etc/passwd")).toThrow();
      expect(() => assertSafeRunId("foo/bar")).toThrow();
      expect(() => assertSafeRunId("foo\\bar")).toThrow();
    });

    it("rejects empty or non-string runIds", () => {
      expect(() => assertSafeRunId("")).toThrow();
      expect(() => assertSafeRunId(undefined as unknown as string)).toThrow();
    });
  });
});
