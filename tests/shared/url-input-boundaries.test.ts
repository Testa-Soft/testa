/**
 * The public entry points that take "a website" must accept incomplete input.
 * These guard against a regression to `z.string().url()`, which rejects
 * everything a human actually types.
 */
import { describe, expect, it } from "vitest";
import { FunnelCrawlInputSchema } from "../../src/workflows/funnel-crawl/schemas.js";
import { AuditRequestSchema } from "../../src/cro/shared/types.js";

describe("FunnelCrawlInputSchema.startUrl", () => {
  it("accepts a bare domain and completes it", () => {
    const parsed = FunnelCrawlInputSchema.parse({ startUrl: "example.com" });
    expect(parsed.startUrl).toBe("https://example.com/");
  });

  it("accepts a bare domain with a path", () => {
    const parsed = FunnelCrawlInputSchema.parse({
      startUrl: "www.example.com/quiz?step=1",
    });
    expect(parsed.startUrl).toBe("https://www.example.com/quiz?step=1");
  });

  it("still rejects input with no plausible host", () => {
    expect(FunnelCrawlInputSchema.safeParse({ startUrl: "nope" }).success).toBe(
      false,
    );
  });
});

describe("AuditRequestSchema.startUrl", () => {
  it("accepts a bare domain and completes it", () => {
    const parsed = AuditRequestSchema.parse({ startUrl: "example.com" });
    expect(parsed.startUrl).toBe("https://example.com/");
  });

  it("is idempotent, so a recovery replay of persisted metadata is stable", () => {
    const once = AuditRequestSchema.parse({ startUrl: "example.com/checkout" });
    const twice = AuditRequestSchema.parse(once);
    expect(twice.startUrl).toBe(once.startUrl);
  });

  it("still rejects a non-http(s) scheme", () => {
    expect(
      AuditRequestSchema.safeParse({ startUrl: "mailto:hi@example.com" })
        .success,
    ).toBe(false);
  });
});
