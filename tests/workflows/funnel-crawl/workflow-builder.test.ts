import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

// Sandbox SCREENSHOT_ROOT before importing (any transitive read happens at
// module load of screenshot-store).
process.env["SCREENSHOT_ROOT"] = path.join(
  os.tmpdir(),
  `workflow-build-test-${Date.now()}`,
);

describe("buildFunnelCrawlWorkflow", () => {
  it("builds a four-step DAG with crawl-funnel → dedupe-screenshots → classify-sections → write-manifest", async () => {
    const { buildFunnelCrawlWorkflow } = await import(
      "../../../src/workflows/funnel-crawl/index.js"
    );

    const wf = buildFunnelCrawlWorkflow();

    expect(wf.name).toBe("funnel-crawl");
    expect(wf.description).toContain("headless browser");

    // Four steps total
    expect(wf.steps.size).toBe(4);
    expect(wf.steps.has("crawl-funnel")).toBe(true);
    expect(wf.steps.has("dedupe-screenshots")).toBe(true);
    expect(wf.steps.has("classify-sections")).toBe(true);
    expect(wf.steps.has("write-manifest")).toBe(true);

    // Layers: crawl-funnel → dedupe-screenshots → classify-sections → write-manifest
    expect(wf.layers).toHaveLength(4);
    expect(wf.layers[0]).toEqual(["crawl-funnel"]);
    expect(wf.layers[1]).toEqual(["dedupe-screenshots"]);
    expect(wf.layers[2]).toEqual(["classify-sections"]);
    expect(wf.layers[3]).toEqual(["write-manifest"]);

    // Dependency wiring
    const writeManifest = wf.steps.get("write-manifest");
    expect(writeManifest?.dependencies).toEqual(["classify-sections"]);

    const classifySections = wf.steps.get("classify-sections");
    expect(classifySections?.dependencies).toEqual(["dedupe-screenshots"]);

    const dedupeScreenshots = wf.steps.get("dedupe-screenshots");
    expect(dedupeScreenshots?.dependencies).toEqual(["crawl-funnel"]);

    const crawlFunnel = wf.steps.get("crawl-funnel");
    expect(crawlFunnel?.dependencies).toEqual([]);
  });

  it("validates workflow-level input via the shared FunnelCrawlInputSchema", async () => {
    const { buildFunnelCrawlWorkflow } = await import(
      "../../../src/workflows/funnel-crawl/index.js"
    );

    const wf = buildFunnelCrawlWorkflow();

    // Valid input
    const ok = wf.inputSchema.safeParse({
      startUrl: "https://example.com",
    });
    expect(ok.success).toBe(true);

    // Invalid: bad URL
    const bad = wf.inputSchema.safeParse({ startUrl: "not-a-url" });
    expect(bad.success).toBe(false);
  });
});
