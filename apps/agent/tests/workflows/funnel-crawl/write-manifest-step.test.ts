import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createAgentContext } from "../../../src/core/agent-context.js";
import type { StepResult } from "../../../src/core/types.js";

// Sandbox SCREENSHOT_ROOT before importing any funnel-crawl module.
const TMP_ROOT = path.join(
  os.tmpdir(),
  `write-manifest-test-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);
process.env["SCREENSHOT_ROOT"] = TMP_ROOT;

describe("writeManifestStep", () => {
  beforeAll(async () => {
    await fs.mkdir(TMP_ROOT, { recursive: true });
  });

  afterAll(async () => {
    await fs.rm(TMP_ROOT, { recursive: true, force: true });
  });

  it("reads the classify-sections output, writes manifest.json, and returns stable URLs", async () => {
    const { writeManifestStep } = await import(
      "../../../src/workflows/funnel-crawl/steps/write-manifest-step.js"
    );
    const { FunnelCrawlOutputSchema } = await import(
      "../../../src/workflows/funnel-crawl/schemas.js"
    );

    const classifyOutput = {
      runId: "run-test-1",
      startUrl: "https://example.com",
      pages: [
        {
          seq: 1,
          url: "https://example.com",
          title: "Home",
          pageType: "landing",
          pathString: "",
          depth: 0,
          isTerminal: false,
          reasoning: "start",
          fullPageScreenshot: "/screenshots/run-test-1/pages/001-home/full.jpg",
          fullPageScreenshotAbsolutePath: "/tmp/x",
          fullPageSizeBytes: 100,
          sections: [
            {
              seq: 1,
              slug: "hero",
              label: "Hero",
              tag: "section",
              bounds: { x: 0, y: 0, width: 1440, height: 600 },
              elementCount: 4,
              screenshotPath:
                "/screenshots/run-test-1/pages/001-home/sections/001-hero__example-domain.jpg",
              screenshotAbsolutePath: "/tmp/x",
              sizeBytes: 50,
              sectionRole: "hero",
              hook: "example-domain",
              semanticSlug: "home/hero__example-domain",
              classifiedBy: "haiku" as const,
            },
          ],
          actions: [],
          capturedAt: new Date().toISOString(),
          pageRole: "home",
          classifiedBy: "haiku" as const,
        },
      ],
      sectionIndex: {
        "home/hero__example-domain": {
          semanticSlug: "home/hero__example-domain",
          runId: "run-test-1",
          pageSeq: 1,
          pageRole: "home",
          pageUrl: "https://example.com",
          sectionSeq: 1,
          sectionRole: "hero",
          hook: "example-domain",
          label: "Hero",
          bounds: { x: 0, y: 0, width: 1440, height: 600 },
          screenshotPath:
            "/screenshots/run-test-1/pages/001-home/sections/001-hero__example-domain.jpg",
          screenshotAbsolutePath: "/tmp/x",
          sizeBytes: 50,
          classifiedBy: "haiku" as const,
        },
      },
      classificationStats: {
        haikuOk: 1,
        haikuPartial: 0,
        fallback: 0,
        collisionsResolved: 0,
      },
      cacheStats: { cacheHits: 0, cacheMisses: 1, cacheSize: 1 },
      durationMs: 1234,
    };

    const stepResult: StepResult = {
      stepId: "classify-sections",
      status: "completed",
      output: classifyOutput,
      startedAt: new Date(),
      completedAt: new Date(),
      durationMs: 1234,
    };

    const ctx = createAgentContext({
      runId: "run-test-1",
      workflowName: "funnel-crawl",
    }).withStepResult("classify-sections", stepResult);

    const output = await writeManifestStep.execute({}, ctx);

    // Validates against the schema — catches any drift.
    const parsed = FunnelCrawlOutputSchema.parse(output);

    expect(parsed.runId).toBe("run-test-1");
    expect(parsed.pageCount).toBe(1);
    expect(parsed.sectionCount).toBe(1);
    expect(parsed.manifestUrl).toBe("/screenshots/run-test-1/manifest.json");
    expect(parsed.pages).toHaveLength(1);
    expect(parsed.sectionIndex["home/hero__example-domain"]).toBeDefined();
    expect(parsed.classificationStats.haikuOk).toBe(1);

    // Manifest file exists on disk under the sandbox and is valid JSON
    // with the embedded URL.
    const manifestPath = parsed.manifestAbsolutePath;
    expect(manifestPath.startsWith(TMP_ROOT)).toBe(true);
    const onDisk = JSON.parse(await fs.readFile(manifestPath, "utf8"));
    expect(onDisk.manifestUrl).toBe("/screenshots/run-test-1/manifest.json");
    expect(onDisk.pageCount).toBe(1);
    expect(onDisk.sectionCount).toBe(1);
    expect(onDisk.sectionIndex["home/hero__example-domain"]).toBeDefined();
  });

  it("throws a StepError if classify-sections produced no output", async () => {
    const { writeManifestStep } = await import(
      "../../../src/workflows/funnel-crawl/steps/write-manifest-step.js"
    );
    const { StepError } = await import("../../../src/core/errors.js");

    const ctx = createAgentContext({
      runId: "run-test-2",
      workflowName: "funnel-crawl",
    });

    await expect(writeManifestStep.execute({}, ctx)).rejects.toBeInstanceOf(
      StepError,
    );
  });
});
