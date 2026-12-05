import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createAgentContext } from "../../../../src/core/agent-context.js";

// Sandboxed storage roots
const TMP_SCREENSHOTS = path.join(
  os.tmpdir(),
  `gen-step-screenshots-${Date.now()}`,
);
const TMP_VARIATIONS = path.join(
  os.tmpdir(),
  `gen-step-variations-${Date.now()}`,
);

process.env["SCREENSHOT_ROOT"] = TMP_SCREENSHOTS;
process.env["VARIATION_ROOT"] = TMP_VARIATIONS;
process.env["GEMINI_API_KEY"] = "test-key";

// Mock GoogleGenAI before importing the step
vi.mock("@google/genai", () => {
  class MockGoogleGenAI {
    models = {
      generateContent: vi.fn().mockResolvedValue({
        candidates: [
          {
            content: {
              parts: [{ inlineData: { data: "GENERATED_IMG_BASE64" } }],
            },
          },
        ],
      }),
    };
  }
  return { GoogleGenAI: MockGoogleGenAI };
});

describe("generateVariationsStep", () => {
  beforeAll(async () => {
    await fs.mkdir(TMP_SCREENSHOTS, { recursive: true });
    await fs.mkdir(TMP_VARIATIONS, { recursive: true });
  });

  afterAll(async () => {
    await fs.rm(TMP_SCREENSHOTS, { recursive: true, force: true });
    await fs.rm(TMP_VARIATIONS, { recursive: true, force: true });
  });

  it("generates variations from a raw base64 image", async () => {
    const { generateVariationsStep } = await import(
      "../../../../src/workflows/variation-generator/steps/generate-variations-step.js"
    );

    const ctx = createAgentContext({
      runId: "test-run-1",
      workflowName: "variation-generator",
      params: {},
    });

    const output = await generateVariationsStep.execute(
      {
        image: "data:image/jpeg;base64,AAAA",
        hypotheses: ["Make the CTA red", "Add social proof"],
      },
      ctx,
    );

    expect(output.sourceImageBase64).toBe("AAAA");
    expect(output.mimeType).toBe("image/jpeg");
    expect(output.variations).toHaveLength(2);
    expect(output.variations[0]!.hypothesis).toBe("Make the CTA red");
    expect(output.variations[0]!.imageBase64).toBe("GENERATED_IMG_BASE64");
  });

  it("generates variations from a screenshot ref", async () => {
    // Write a fake screenshot file
    const pageDir = path.join(TMP_SCREENSHOTS, "crawl-abc", "pages", "001-home");
    await fs.mkdir(pageDir, { recursive: true });
    await fs.writeFile(path.join(pageDir, "full.jpg"), "fake-jpeg-data");

    const { generateVariationsStep } = await import(
      "../../../../src/workflows/variation-generator/steps/generate-variations-step.js"
    );

    const ctx = createAgentContext({
      runId: "test-run-2",
      workflowName: "variation-generator",
      params: {},
    });

    const output = await generateVariationsStep.execute(
      {
        screenshotRef: { runId: "crawl-abc", pageSlug: "001-home" },
        hypotheses: ["Simplify navigation"],
      },
      ctx,
    );

    // The base64 should be the base64 encoding of "fake-jpeg-data"
    expect(output.sourceImageBase64).toBe(
      Buffer.from("fake-jpeg-data").toString("base64"),
    );
    expect(output.mimeType).toBe("image/jpeg");
    expect(output.variations).toHaveLength(1);
  });

  it("uses context.runId as fallback when no runId/name provided", async () => {
    const { generateVariationsStep } = await import(
      "../../../../src/workflows/variation-generator/steps/generate-variations-step.js"
    );

    const ctx = createAgentContext({
      runId: "ctx-fallback-id",
      workflowName: "variation-generator",
      params: {},
    });

    const output = await generateVariationsStep.execute(
      {
        image: "BBBB",
        hypotheses: ["Test"],
      },
      ctx,
    );

    expect(output.runId).toBe("ctx-fallback-id");
  });

  it("throws when no Gemini credential is available", async () => {
    const saved = {
      GEMINI_API_KEY: process.env["GEMINI_API_KEY"],
      GEMINI_API_KEY_NEW: process.env["GEMINI_API_KEY_NEW"],
      GEMINI_VERTEX_API_KEY: process.env["GEMINI_VERTEX_API_KEY"],
    };
    delete process.env["GEMINI_API_KEY"];
    delete process.env["GEMINI_API_KEY_NEW"];
    delete process.env["GEMINI_VERTEX_API_KEY"];

    const { generateVariationsStep } = await import(
      "../../../../src/workflows/variation-generator/steps/generate-variations-step.js"
    );

    const ctx = createAgentContext({
      runId: "test-no-key",
      workflowName: "variation-generator",
      params: {},
    });

    await expect(
      generateVariationsStep.execute(
        { image: "AAAA", hypotheses: ["Test"] },
        ctx,
      ),
    ).rejects.toThrow(/Gemini is not configured/);

    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
});
