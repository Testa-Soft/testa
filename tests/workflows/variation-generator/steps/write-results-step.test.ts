import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createAgentContext } from "../../../../src/core/agent-context.js";
import type { GenerateStepOutput } from "../../../../src/workflows/variation-generator/schemas.js";

// Sandboxed variation root
const TMP_ROOT = path.join(
  os.tmpdir(),
  `write-results-test-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);
process.env["VARIATION_ROOT"] = TMP_ROOT;

describe("writeResultsStep", () => {
  beforeAll(async () => {
    await fs.mkdir(TMP_ROOT, { recursive: true });
  });

  afterAll(async () => {
    await fs.rm(TMP_ROOT, { recursive: true, force: true });
  });

  it("writes source, variations, and manifest to disk", async () => {
    const { writeResultsStep } = await import(
      "../../../../src/workflows/variation-generator/steps/write-results-step.js"
    );

    const genOutput: GenerateStepOutput = {
      runId: "wr-test-1",
      sourceImageBase64: Buffer.from("source-jpeg").toString("base64"),
      mimeType: "image/jpeg",
      variations: [
        {
          hypothesis: "Make the CTA red",
          imageBase64: Buffer.from("variation-1-png").toString("base64"),
        },
        {
          hypothesis: "Add social proof",
          imageBase64: Buffer.from("variation-2-png").toString("base64"),
        },
      ],
    };

    const ctx = createAgentContext({
      runId: "wr-test-1",
      workflowName: "variation-generator",
    }).withStepResult("generate-variations", {
      stepId: "generate-variations",
      status: "completed",
      output: genOutput,
      startedAt: new Date(),
    });

    const output = await writeResultsStep.execute(genOutput, ctx);

    // Check output structure
    expect(output.runId).toBe("wr-test-1");
    expect(output.count).toBe(2);
    expect(output.manifestUrl).toBe("/variations/wr-test-1/manifest.json");
    expect(output.sourceUrl).toBe("/variations/wr-test-1/source.jpg");
    expect(output.variations).toHaveLength(2);
    expect(output.variations[0]!.url).toContain("/variations/wr-test-1/001-");
    expect(output.variations[0]!.url).toMatch(/\.png$/);
    expect(output.variations[1]!.url).toContain("/variations/wr-test-1/002-");

    // Verify files exist on disk
    const runDir = path.join(TMP_ROOT, "wr-test-1");
    const manifest = JSON.parse(
      await fs.readFile(path.join(runDir, "manifest.json"), "utf8"),
    );
    expect(manifest.runId).toBe("wr-test-1");
    expect(manifest.count).toBe(2);

    const sourceData = await fs.readFile(path.join(runDir, "source.jpg"));
    expect(sourceData.toString()).toBe("source-jpeg");
  });

  it("throws when generate-variations output is missing", async () => {
    const { writeResultsStep } = await import(
      "../../../../src/workflows/variation-generator/steps/write-results-step.js"
    );

    const ctx = createAgentContext({
      runId: "wr-test-2",
      workflowName: "variation-generator",
    });

    await expect(
      writeResultsStep.execute({} as any, ctx),
    ).rejects.toThrow("Missing output from generate-variations");
  });
});
