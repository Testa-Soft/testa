import { describe, expect, it } from "vitest";
import {
  CLASSIFY_PAGE_TOOL_INPUT_SCHEMA,
  ClassifyLlmPageSchema,
  ClassifyLlmSectionSchema,
  PAGE_ROLE_VOCAB,
  SECTION_ROLE_VOCAB,
  emptyClassifyLlmPage,
} from "../../../../src/workflows/funnel-crawl/classification/llm-schemas.js";

describe("classification llm-schemas", () => {
  describe("vocabularies", () => {
    it("PAGE_ROLE_VOCAB contains every role we rely on in fallbacks", () => {
      const required = ["home", "pricing", "product", "checkout", "other"];
      for (const r of required) {
        expect(PAGE_ROLE_VOCAB).toContain(r);
      }
    });

    it("SECTION_ROLE_VOCAB contains every role we rely on in fallbacks", () => {
      const required = [
        "hero",
        "features",
        "pricing",
        "faq",
        "footer",
        "form",
        "other",
      ];
      for (const r of required) {
        expect(SECTION_ROLE_VOCAB).toContain(r);
      }
    });
  });

  describe("ClassifyLlmSectionSchema", () => {
    it("accepts a canonical section entry", () => {
      const parsed = ClassifyLlmSectionSchema.safeParse({
        sectionSeq: 3,
        sectionRole: "hero",
        hook: "free_trial",
      });
      expect(parsed.success).toBe(true);
    });

    it("rejects sectionRole outside the fixed vocabulary", () => {
      const parsed = ClassifyLlmSectionSchema.safeParse({
        sectionSeq: 1,
        sectionRole: "totally_made_up",
        hook: "hero",
      });
      expect(parsed.success).toBe(false);
    });

    it("rejects sectionSeq less than 1", () => {
      const parsed = ClassifyLlmSectionSchema.safeParse({
        sectionSeq: 0,
        sectionRole: "hero",
        hook: "hero",
      });
      expect(parsed.success).toBe(false);
    });

    it("rejects hook that isn't slug-shaped", () => {
      const parsed = ClassifyLlmSectionSchema.safeParse({
        sectionSeq: 1,
        sectionRole: "hero",
        hook: "Not A Slug",
      });
      expect(parsed.success).toBe(false);
    });

    it("rejects hook longer than HOOK_MAX_LEN", () => {
      const longHook = "a".repeat(61);
      const parsed = ClassifyLlmSectionSchema.safeParse({
        sectionSeq: 1,
        sectionRole: "hero",
        hook: longHook,
      });
      expect(parsed.success).toBe(false);
    });
  });

  describe("ClassifyLlmPageSchema", () => {
    it("accepts a canonical page with zero sections", () => {
      const parsed = ClassifyLlmPageSchema.safeParse({
        pageRole: "home",
        sections: [],
      });
      expect(parsed.success).toBe(true);
    });

    it("accepts a canonical page with multiple sections", () => {
      const parsed = ClassifyLlmPageSchema.safeParse({
        pageRole: "pricing",
        sections: [
          { sectionSeq: 1, sectionRole: "hero", hook: "lab_test" },
          { sectionSeq: 2, sectionRole: "pricing", hook: "monthly_plan" },
          { sectionSeq: 3, sectionRole: "faq", hook: "money_back" },
        ],
      });
      expect(parsed.success).toBe(true);
    });

    it("rejects pageRole outside the fixed vocabulary", () => {
      const parsed = ClassifyLlmPageSchema.safeParse({
        pageRole: "dashboard",
        sections: [],
      });
      expect(parsed.success).toBe(false);
    });

    it("rejects when a single section is invalid", () => {
      const parsed = ClassifyLlmPageSchema.safeParse({
        pageRole: "home",
        sections: [
          { sectionSeq: 1, sectionRole: "hero", hook: "ok" },
          { sectionSeq: 2, sectionRole: "not_a_role", hook: "ok" },
        ],
      });
      expect(parsed.success).toBe(false);
    });
  });

  describe("CLASSIFY_PAGE_TOOL_INPUT_SCHEMA", () => {
    it("is a JSON Schema object with required fields", () => {
      expect(CLASSIFY_PAGE_TOOL_INPUT_SCHEMA.type).toBe("object");
      expect(CLASSIFY_PAGE_TOOL_INPUT_SCHEMA.required).toEqual([
        "pageRole",
        "sections",
      ]);
    });

    it("pageRole enum matches PAGE_ROLE_VOCAB", () => {
      const pageRoleProp =
        CLASSIFY_PAGE_TOOL_INPUT_SCHEMA.properties.pageRole;
      expect(pageRoleProp.enum).toEqual([...PAGE_ROLE_VOCAB]);
    });

    it("section sectionRole enum matches SECTION_ROLE_VOCAB", () => {
      const sectionRoleProp =
        CLASSIFY_PAGE_TOOL_INPUT_SCHEMA.properties.sections.items.properties
          .sectionRole;
      expect(sectionRoleProp.enum).toEqual([...SECTION_ROLE_VOCAB]);
    });
  });

  describe("emptyClassifyLlmPage", () => {
    it("returns a schema-valid empty page", () => {
      const empty = emptyClassifyLlmPage();
      const parsed = ClassifyLlmPageSchema.safeParse(empty);
      expect(parsed.success).toBe(true);
      expect(empty.pageRole).toBe("other");
      expect(empty.sections).toEqual([]);
    });
  });
});
