import { describe, expect, it } from "vitest";
import {
  assertSafeSemanticSegment,
  assertSafeSemanticSlug,
  buildSemanticSlug,
  SemanticSlugAllocator,
  toSemanticSegment,
} from "../../../src/workflows/funnel-crawl/classification/semantic-slug.js";
import {
  HOOK_MAX_LEN,
  PAGE_ROLE_MAX_LEN,
  SECTION_ROLE_MAX_LEN,
  SEMANTIC_SEGMENT_RE,
  SEMANTIC_SLUG_MAX_LEN,
  SEMANTIC_SLUG_RE,
} from "../../../src/workflows/funnel-crawl/schemas.js";

describe("toSemanticSegment", () => {
  it("passes through already-canonical segments", () => {
    expect(toSemanticSegment("hero", SECTION_ROLE_MAX_LEN)).toBe("hero");
    expect(toSemanticSegment("free-trial-cta", HOOK_MAX_LEN)).toBe(
      "free-trial-cta",
    );
    expect(toSemanticSegment("page_role", PAGE_ROLE_MAX_LEN)).toBe("page_role");
  });

  it("lowercases uppercase input", () => {
    expect(toSemanticSegment("HERO", SECTION_ROLE_MAX_LEN)).toBe("hero");
    expect(toSemanticSegment("CallToAction", HOOK_MAX_LEN)).toBe(
      "calltoaction",
    );
  });

  it("strips special characters", () => {
    expect(toSemanticSegment("home!", PAGE_ROLE_MAX_LEN)).toBe("home");
    expect(toSemanticSegment("hero@#", SECTION_ROLE_MAX_LEN)).toBe("hero");
    expect(toSemanticSegment("free trial!", HOOK_MAX_LEN)).toBe("free_trial");
    expect(toSemanticSegment("A B C", HOOK_MAX_LEN)).toBe("a_b_c");
  });

  it("replaces NUL bytes and control chars with a safe separator", () => {
    // Control characters become `_` (not stripped) so legitimate word
    // boundaries embedded in LLM output are preserved as separators.
    expect(toSemanticSegment("he\u0000ro", SECTION_ROLE_MAX_LEN)).toBe(
      "he_ro",
    );
    expect(toSemanticSegment("hook\r\nname", HOOK_MAX_LEN)).toBe("hook_name");
    expect(toSemanticSegment("tab\tvalue", HOOK_MAX_LEN)).toBe("tab_value");
  });

  it("enforces per-segment length caps", () => {
    const longInput = "a".repeat(200);
    expect(toSemanticSegment(longInput, PAGE_ROLE_MAX_LEN)?.length).toBe(
      PAGE_ROLE_MAX_LEN,
    );
    expect(toSemanticSegment(longInput, SECTION_ROLE_MAX_LEN)?.length).toBe(
      SECTION_ROLE_MAX_LEN,
    );
    expect(toSemanticSegment(longInput, HOOK_MAX_LEN)?.length).toBe(
      HOOK_MAX_LEN,
    );
  });

  it("returns null for unusable input", () => {
    expect(toSemanticSegment("", SECTION_ROLE_MAX_LEN)).toBeNull();
    expect(toSemanticSegment(null, SECTION_ROLE_MAX_LEN)).toBeNull();
    expect(toSemanticSegment(undefined, SECTION_ROLE_MAX_LEN)).toBeNull();
    expect(toSemanticSegment("!!!", SECTION_ROLE_MAX_LEN)).toBeNull();
    expect(toSemanticSegment("   ", SECTION_ROLE_MAX_LEN)).toBeNull();
  });

  it("rewrites reserved names to a suffixed variant", () => {
    // Reserved names are folded into a form the allocator can still
    // treat as a normal segment, never rejected outright.
    expect(toSemanticSegment("manifest", SECTION_ROLE_MAX_LEN)).toBe(
      "manifest-x",
    );
    expect(toSemanticSegment("pages", SECTION_ROLE_MAX_LEN)).toBe("pages-x");
    expect(toSemanticSegment("sections", SECTION_ROLE_MAX_LEN)).toBe(
      "sections-x",
    );
    expect(toSemanticSegment("full", SECTION_ROLE_MAX_LEN)).toBe("full-x");
    expect(toSemanticSegment("api", SECTION_ROLE_MAX_LEN)).toBe("api-x");
    expect(toSemanticSegment("system", SECTION_ROLE_MAX_LEN)).toBe("system-x");
    expect(toSemanticSegment("con", SECTION_ROLE_MAX_LEN)).toBe("con-x");
    expect(toSemanticSegment("nul", SECTION_ROLE_MAX_LEN)).toBe("nul-x");
    expect(toSemanticSegment("prn", SECTION_ROLE_MAX_LEN)).toBe("prn-x");
    expect(toSemanticSegment("aux", SECTION_ROLE_MAX_LEN)).toBe("aux-x");
  });

  it("strips dot/dot-dot traversal attempts", () => {
    // The `.` / `..` literals are either reserved (after sanitize they
    // become empty or `.` which gets stripped by safeSlug) or rewritten.
    expect(toSemanticSegment(".", SECTION_ROLE_MAX_LEN)).toBeNull();
    expect(toSemanticSegment("..", SECTION_ROLE_MAX_LEN)).toBeNull();
    expect(toSemanticSegment("../etc", SECTION_ROLE_MAX_LEN)).toBe("etc");
  });

  it("accepts digits-only segments", () => {
    expect(toSemanticSegment("404", SECTION_ROLE_MAX_LEN)).toBe("404");
    expect(toSemanticSegment("2024-sale", HOOK_MAX_LEN)).toBe("2024-sale");
  });

  it("handles unicode by stripping to ASCII", () => {
    expect(toSemanticSegment("Zürich", PAGE_ROLE_MAX_LEN)).toBe("z_rich");
    expect(toSemanticSegment("Café Menu", SECTION_ROLE_MAX_LEN)).toBe(
      "caf_menu",
    );
  });
});

describe("buildSemanticSlug", () => {
  it("builds the canonical shape for valid inputs", () => {
    expect(
      buildSemanticSlug({
        pageRole: "home",
        sectionRole: "hero",
        hook: "free-trial-cta",
      }),
    ).toBe("home/hero__free-trial-cta");
  });

  it("lowercases and sanitizes each segment", () => {
    expect(
      buildSemanticSlug({
        pageRole: "Home!",
        sectionRole: "HERO@",
        hook: "Free Trial!",
      }),
    ).toBe("home/hero__free_trial");
  });

  it("returns null if any segment fails to sanitize", () => {
    expect(
      buildSemanticSlug({ pageRole: "", sectionRole: "hero", hook: "cta" }),
    ).toBeNull();
    expect(
      buildSemanticSlug({ pageRole: "home", sectionRole: "", hook: "cta" }),
    ).toBeNull();
    expect(
      buildSemanticSlug({ pageRole: "home", sectionRole: "hero", hook: "" }),
    ).toBeNull();
    expect(
      buildSemanticSlug({ pageRole: "!!!", sectionRole: "hero", hook: "cta" }),
    ).toBeNull();
  });

  it("produces slugs that match the canonical regex", () => {
    const slug = buildSemanticSlug({
      pageRole: "pricing",
      sectionRole: "feature_grid",
      hook: "annual-discount",
    });
    expect(slug).not.toBeNull();
    expect(SEMANTIC_SLUG_RE.test(slug!)).toBe(true);
  });

  it("truncates oversize hooks to fit the slug length cap", () => {
    const longHook = "a".repeat(HOOK_MAX_LEN);
    const slug = buildSemanticSlug({
      pageRole: "a".repeat(PAGE_ROLE_MAX_LEN),
      sectionRole: "b".repeat(SECTION_ROLE_MAX_LEN),
      hook: longHook,
    });
    expect(slug).not.toBeNull();
    expect(slug!.length).toBeLessThanOrEqual(SEMANTIC_SLUG_MAX_LEN);
    expect(SEMANTIC_SLUG_RE.test(slug!)).toBe(true);
  });

  it("folds reserved names via segment rewrite", () => {
    expect(
      buildSemanticSlug({
        pageRole: "manifest",
        sectionRole: "hero",
        hook: "cta",
      }),
    ).toBe("manifest-x/hero__cta");
    expect(
      buildSemanticSlug({
        pageRole: "home",
        sectionRole: "sections",
        hook: "cta",
      }),
    ).toBe("home/sections-x__cta");
  });
});

describe("assertSafeSemanticSegment", () => {
  it("accepts valid segments", () => {
    expect(() => assertSafeSemanticSegment("home", "pageRole")).not.toThrow();
    expect(() => assertSafeSemanticSegment("hero", "sectionRole")).not.toThrow();
    expect(() =>
      assertSafeSemanticSegment("free-trial-cta", "hook"),
    ).not.toThrow();
    expect(() => assertSafeSemanticSegment("2024-sale", "hook")).not.toThrow();
  });

  it("rejects non-strings", () => {
    expect(() => assertSafeSemanticSegment(null as unknown, "x")).toThrow();
    expect(() =>
      assertSafeSemanticSegment(undefined as unknown, "x"),
    ).toThrow();
    expect(() => assertSafeSemanticSegment(42 as unknown, "x")).toThrow();
    expect(() => assertSafeSemanticSegment({} as unknown, "x")).toThrow();
  });

  it("rejects empty string", () => {
    expect(() => assertSafeSemanticSegment("", "x")).toThrow();
  });

  it("rejects uppercase", () => {
    expect(() => assertSafeSemanticSegment("Home", "pageRole")).toThrow();
    expect(() => assertSafeSemanticSegment("HERO", "sectionRole")).toThrow();
  });

  it("rejects leading special chars", () => {
    expect(() => assertSafeSemanticSegment("_home", "x")).toThrow();
    expect(() => assertSafeSemanticSegment("-home", "x")).toThrow();
    expect(() => assertSafeSemanticSegment(".home", "x")).toThrow();
  });

  it("rejects traversal segments", () => {
    expect(() => assertSafeSemanticSegment(".", "x")).toThrow();
    expect(() => assertSafeSemanticSegment("..", "x")).toThrow();
    expect(() => assertSafeSemanticSegment("a/b", "x")).toThrow();
    expect(() => assertSafeSemanticSegment("a\\b", "x")).toThrow();
  });

  it("rejects each reserved name individually", () => {
    const reserved = [
      "manifest",
      "pages",
      "sections",
      "full",
      "api",
      "system",
      "con",
      "nul",
      "prn",
      "aux",
    ];
    for (const name of reserved) {
      expect(() => assertSafeSemanticSegment(name, "x")).toThrow();
    }
  });
});

describe("assertSafeSemanticSlug", () => {
  it("accepts canonical slugs", () => {
    expect(() =>
      assertSafeSemanticSlug("home/hero__free-trial-cta"),
    ).not.toThrow();
    expect(() =>
      assertSafeSemanticSlug("pricing/feature_grid__annual-discount"),
    ).not.toThrow();
    expect(() =>
      assertSafeSemanticSlug("home/hero__example-domain-2"),
    ).not.toThrow();
    expect(() => assertSafeSemanticSlug("home/hero__cta-42")).not.toThrow();
  });

  it("rejects non-strings", () => {
    expect(() => assertSafeSemanticSlug(null as unknown)).toThrow();
    expect(() => assertSafeSemanticSlug(42 as unknown)).toThrow();
    expect(() => assertSafeSemanticSlug({} as unknown)).toThrow();
  });

  it("rejects empty string", () => {
    expect(() => assertSafeSemanticSlug("")).toThrow();
  });

  it("rejects slugs with no separator", () => {
    expect(() => assertSafeSemanticSlug("home-hero-cta")).toThrow();
  });

  it("rejects slugs with two slashes", () => {
    expect(() => assertSafeSemanticSlug("home/hero/cta")).toThrow();
    expect(() => assertSafeSemanticSlug("home/hero__cta/extra")).toThrow();
  });

  it("rejects slugs missing the `__` separator", () => {
    expect(() => assertSafeSemanticSlug("home/hero-cta")).toThrow();
    expect(() => assertSafeSemanticSlug("home/hero_cta")).toThrow();
  });

  it("rejects slugs with uppercase", () => {
    expect(() => assertSafeSemanticSlug("Home/hero__cta")).toThrow();
    expect(() => assertSafeSemanticSlug("home/HERO__cta")).toThrow();
    expect(() => assertSafeSemanticSlug("home/hero__CTA")).toThrow();
  });

  it("rejects slugs containing traversal", () => {
    expect(() => assertSafeSemanticSlug("home/../etc")).toThrow();
    expect(() => assertSafeSemanticSlug("../home/hero__cta")).toThrow();
    expect(() => assertSafeSemanticSlug("home/hero__../cta")).toThrow();
  });

  it("rejects slugs with dot segments", () => {
    expect(() => assertSafeSemanticSlug("./hero__cta")).toThrow();
    expect(() => assertSafeSemanticSlug("home/./cta")).toThrow();
  });

  it("rejects slugs with leading non-alnum in a segment", () => {
    expect(() => assertSafeSemanticSlug("_home/hero__cta")).toThrow();
    expect(() => assertSafeSemanticSlug("home/_hero__cta")).toThrow();
    expect(() => assertSafeSemanticSlug("home/hero___cta")).toThrow();
  });

  it("rejects slugs exceeding the max length", () => {
    const huge = `${"a".repeat(40)}/${"b".repeat(40)}__${"c".repeat(200)}`;
    expect(() => assertSafeSemanticSlug(huge)).toThrow();
  });

  it("rejects slugs with reserved page roles", () => {
    expect(() => assertSafeSemanticSlug("manifest/hero__cta")).toThrow();
    expect(() => assertSafeSemanticSlug("api/hero__cta")).toThrow();
    expect(() => assertSafeSemanticSlug("pages/hero__cta")).toThrow();
  });

  it("rejects slugs with reserved section roles", () => {
    expect(() => assertSafeSemanticSlug("home/manifest__cta")).toThrow();
    expect(() => assertSafeSemanticSlug("home/sections__cta")).toThrow();
  });

  it("rejects slugs with reserved hooks", () => {
    expect(() => assertSafeSemanticSlug("home/hero__manifest")).toThrow();
    expect(() => assertSafeSemanticSlug("home/hero__manifest-2")).toThrow();
  });
});

describe("SemanticSlugAllocator", () => {
  it("returns the bare slug when there is no collision", () => {
    const alloc = new SemanticSlugAllocator();
    const slug = alloc.allocate({
      pageRole: "home",
      sectionRole: "hero",
      hook: "cta",
    });
    expect(slug).toBe("home/hero__cta");
    expect(alloc.collisionsResolved).toBe(0);
  });

  it("appends -2, -3 on collision", () => {
    const alloc = new SemanticSlugAllocator();
    expect(
      alloc.allocate({ pageRole: "home", sectionRole: "hero", hook: "cta" }),
    ).toBe("home/hero__cta");
    expect(
      alloc.allocate({ pageRole: "home", sectionRole: "hero", hook: "cta" }),
    ).toBe("home/hero__cta-2");
    expect(
      alloc.allocate({ pageRole: "home", sectionRole: "hero", hook: "cta" }),
    ).toBe("home/hero__cta-3");
    expect(alloc.collisionsResolved).toBe(2);
  });

  it("treats different pageRoles as independent namespaces", () => {
    const alloc = new SemanticSlugAllocator();
    expect(
      alloc.allocate({ pageRole: "home", sectionRole: "hero", hook: "cta" }),
    ).toBe("home/hero__cta");
    expect(
      alloc.allocate({
        pageRole: "pricing",
        sectionRole: "hero",
        hook: "cta",
      }),
    ).toBe("pricing/hero__cta");
    expect(alloc.collisionsResolved).toBe(0);
  });

  it("treats different sectionRoles as independent namespaces", () => {
    const alloc = new SemanticSlugAllocator();
    expect(
      alloc.allocate({ pageRole: "home", sectionRole: "hero", hook: "cta" }),
    ).toBe("home/hero__cta");
    expect(
      alloc.allocate({
        pageRole: "home",
        sectionRole: "features",
        hook: "cta",
      }),
    ).toBe("home/features__cta");
    expect(alloc.collisionsResolved).toBe(0);
  });

  it("only increments collisionsResolved on actual collisions", () => {
    const alloc = new SemanticSlugAllocator();
    alloc.allocate({ pageRole: "home", sectionRole: "hero", hook: "a" });
    alloc.allocate({ pageRole: "home", sectionRole: "hero", hook: "b" });
    alloc.allocate({ pageRole: "home", sectionRole: "hero", hook: "c" });
    expect(alloc.collisionsResolved).toBe(0);
  });

  it("returns null when input cannot be sanitized", () => {
    const alloc = new SemanticSlugAllocator();
    expect(
      alloc.allocate({ pageRole: "", sectionRole: "hero", hook: "cta" }),
    ).toBeNull();
    expect(
      alloc.allocate({ pageRole: "home", sectionRole: "!!!", hook: "cta" }),
    ).toBeNull();
  });

  it("handles 50 sections without collisions by building distinct base slugs", () => {
    const alloc = new SemanticSlugAllocator();
    const slugs = new Set<string>();
    for (let i = 1; i <= 50; i++) {
      const slug = alloc.allocate({
        pageRole: "home",
        sectionRole: "section",
        hook: `seq-${i}`,
      });
      expect(slug).not.toBeNull();
      slugs.add(slug!);
    }
    expect(slugs.size).toBe(50);
    expect(alloc.collisionsResolved).toBe(0);
  });

  it("deduplicates 50 identical sections via numeric suffixes", () => {
    const alloc = new SemanticSlugAllocator();
    const slugs = new Set<string>();
    for (let i = 0; i < 50; i++) {
      const slug = alloc.allocate({
        pageRole: "home",
        sectionRole: "hero",
        hook: "cta",
      });
      expect(slug).not.toBeNull();
      slugs.add(slug!);
    }
    expect(slugs.size).toBe(50);
    expect(alloc.collisionsResolved).toBe(49);
    expect(slugs.has("home/hero__cta")).toBe(true);
    expect(slugs.has("home/hero__cta-2")).toBe(true);
    expect(slugs.has("home/hero__cta-50")).toBe(true);
  });

  it("folds reserved segments through the rewrite path and still allocates", () => {
    const alloc = new SemanticSlugAllocator();
    const slug = alloc.allocate({
      pageRole: "manifest",
      sectionRole: "hero",
      hook: "cta",
    });
    expect(slug).toBe("manifest-x/hero__cta");
  });

  it("snapshot() returns all allocated slugs", () => {
    const alloc = new SemanticSlugAllocator();
    alloc.allocate({ pageRole: "home", sectionRole: "hero", hook: "a" });
    alloc.allocate({ pageRole: "home", sectionRole: "hero", hook: "b" });
    const snapshot = alloc.snapshot();
    expect(snapshot).toContain("home/hero__a");
    expect(snapshot).toContain("home/hero__b");
    expect(snapshot.length).toBe(2);
  });
});

describe("regex sanity (integration with schemas.ts)", () => {
  it("SEMANTIC_SEGMENT_RE matches what toSemanticSegment produces", () => {
    const samples = [
      "home",
      "hero",
      "free-trial-cta",
      "feature_grid",
      "2024-sale",
      "404",
    ];
    for (const s of samples) {
      expect(SEMANTIC_SEGMENT_RE.test(s)).toBe(true);
    }
  });

  it("SEMANTIC_SLUG_RE matches what buildSemanticSlug produces", () => {
    const samples = [
      buildSemanticSlug({ pageRole: "home", sectionRole: "hero", hook: "cta" }),
      buildSemanticSlug({
        pageRole: "pricing",
        sectionRole: "feature_grid",
        hook: "annual-discount",
      }),
      buildSemanticSlug({
        pageRole: "home",
        sectionRole: "hero",
        hook: "2024-sale",
      }),
    ];
    for (const slug of samples) {
      expect(slug).not.toBeNull();
      expect(SEMANTIC_SLUG_RE.test(slug!)).toBe(true);
    }
  });
});
