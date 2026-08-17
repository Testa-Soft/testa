import { describe, expect, it } from "vitest";
import {
  normalizeWebsiteUrl,
  tryNormalizeWebsiteUrl,
  WebsiteUrlSchema,
} from "../../src/shared/url.js";
import { ValidationError } from "../../src/core/errors.js";

describe("normalizeWebsiteUrl", () => {
  it("passes through an already-complete https URL", () => {
    expect(normalizeWebsiteUrl("https://example.com/")).toBe(
      "https://example.com/",
    );
  });

  it("adds https:// when the scheme is missing", () => {
    expect(normalizeWebsiteUrl("example.com")).toBe("https://example.com/");
  });

  it("adds https:// to a bare www host", () => {
    expect(normalizeWebsiteUrl("www.example.com")).toBe(
      "https://www.example.com/",
    );
  });

  it("keeps path, query and hash when adding the scheme", () => {
    expect(normalizeWebsiteUrl("example.com/quiz?step=1#top")).toBe(
      "https://example.com/quiz?step=1#top",
    );
  });

  it("trims surrounding whitespace", () => {
    expect(normalizeWebsiteUrl("  example.com  ")).toBe("https://example.com/");
  });

  it("strips wrapping quotes pasted from spreadsheets", () => {
    expect(normalizeWebsiteUrl('"example.com"')).toBe("https://example.com/");
  });

  it("preserves an explicit http:// scheme", () => {
    expect(normalizeWebsiteUrl("http://example.com")).toBe(
      "http://example.com/",
    );
  });

  it("lowercases the scheme and host but not the path", () => {
    expect(normalizeWebsiteUrl("HTTPS://Example.COM/Quiz")).toBe(
      "https://example.com/Quiz",
    );
  });

  it("treats a bare host:port as a host, not a scheme", () => {
    expect(normalizeWebsiteUrl("example.com:3000/checkout")).toBe(
      "https://example.com:3000/checkout",
    );
  });

  it("accepts localhost with a port", () => {
    expect(normalizeWebsiteUrl("localhost:3005/console")).toBe(
      "https://localhost:3005/console",
    );
  });

  it("upgrades a protocol-relative URL to https", () => {
    expect(normalizeWebsiteUrl("//example.com/path")).toBe(
      "https://example.com/path",
    );
  });

  it("accepts an IP host", () => {
    expect(normalizeWebsiteUrl("127.0.0.1:8080")).toBe(
      "https://127.0.0.1:8080/",
    );
  });

  it("accepts an internationalized domain", () => {
    expect(normalizeWebsiteUrl("münchen.de")).toBe("https://xn--mnchen-3ya.de/");
  });

  it("rejects an empty string", () => {
    expect(() => normalizeWebsiteUrl("")).toThrow(ValidationError);
    expect(() => normalizeWebsiteUrl("   ")).toThrow(ValidationError);
  });

  it("rejects a non-http(s) scheme", () => {
    expect(() => normalizeWebsiteUrl("mailto:hi@example.com")).toThrow(
      /http or https/i,
    );
    expect(() => normalizeWebsiteUrl("ftp://example.com")).toThrow(
      /http or https/i,
    );
    expect(() => normalizeWebsiteUrl("javascript:alert(1)")).toThrow(
      /http or https/i,
    );
  });

  it("rejects a dotless host that is not localhost", () => {
    expect(() => normalizeWebsiteUrl("not a website")).toThrow(ValidationError);
    expect(() => normalizeWebsiteUrl("example")).toThrow(ValidationError);
  });

  it("rejects a host-less URL", () => {
    expect(() => normalizeWebsiteUrl("https://")).toThrow(ValidationError);
    expect(() => normalizeWebsiteUrl("/just/a/path")).toThrow(ValidationError);
  });
});

describe("tryNormalizeWebsiteUrl", () => {
  it("returns the normalized URL when valid", () => {
    expect(tryNormalizeWebsiteUrl("example.com")).toBe("https://example.com/");
  });

  it("returns null instead of throwing when invalid", () => {
    expect(tryNormalizeWebsiteUrl("not a website")).toBeNull();
    expect(tryNormalizeWebsiteUrl("")).toBeNull();
  });
});

describe("WebsiteUrlSchema", () => {
  it("normalizes on parse", () => {
    expect(WebsiteUrlSchema.parse("example.com")).toBe("https://example.com/");
  });

  it("fails with a readable issue message", () => {
    const result = WebsiteUrlSchema.safeParse("not a website");
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues[0]?.message).toMatch(/website/i);
    }
  });
});
