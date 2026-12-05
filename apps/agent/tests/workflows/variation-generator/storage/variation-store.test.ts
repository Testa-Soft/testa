import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

// Set VARIATION_ROOT before dynamic import (module reads at load time).
const TMP_ROOT = path.join(
  os.tmpdir(),
  `variation-store-test-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);
process.env["VARIATION_ROOT"] = TMP_ROOT;

describe("VariationStore", () => {
  beforeAll(async () => {
    await fs.mkdir(TMP_ROOT, { recursive: true });
  });

  afterAll(async () => {
    await fs.rm(TMP_ROOT, { recursive: true, force: true });
  });

  it("writes source image and returns stable API path", async () => {
    const { VariationStore, VARIATION_URL_PREFIX } = await import(
      "../../../../src/workflows/variation-generator/storage/variation-store.js"
    );

    const store = new VariationStore("run-v1");
    await store.init();

    const buf = Buffer.from("fake-source-jpeg");
    const ref = await store.writeSource(buf);

    expect(ref.apiPath).toBe(`${VARIATION_URL_PREFIX}/run-v1/source.jpg`);
    expect(ref.relativePath).toBe("source.jpg");
    expect(ref.sizeBytes).toBe(buf.byteLength);

    const written = await fs.readFile(ref.absolutePath);
    expect(written.equals(buf)).toBe(true);
    expect(ref.absolutePath.startsWith(TMP_ROOT)).toBe(true);
  });

  it("writes variation images with seq-slug filenames", async () => {
    const { VariationStore } = await import(
      "../../../../src/workflows/variation-generator/storage/variation-store.js"
    );

    const store = new VariationStore("run-v2");
    await store.init();

    const buf = Buffer.from("fake-png");
    const ref = await store.writeVariation(1, "Make the CTA red", buf);

    expect(ref.apiPath).toBe(
      "/variations/run-v2/001-make_the_cta_red.png",
    );
    expect(ref.relativePath).toBe("001-make_the_cta_red.png");

    const written = await fs.readFile(ref.absolutePath);
    expect(written.equals(buf)).toBe(true);
  });

  it("writes manifest.json at the run root", async () => {
    const { VariationStore } = await import(
      "../../../../src/workflows/variation-generator/storage/variation-store.js"
    );

    const store = new VariationStore("run-v3");
    await store.init();

    const manifest = { runId: "run-v3", count: 2 };
    const ref = await store.writeManifest(manifest);

    expect(ref.apiPath).toBe("/variations/run-v3/manifest.json");

    const parsed = JSON.parse(await fs.readFile(ref.absolutePath, "utf8"));
    expect(parsed).toEqual(manifest);
  });

  it("rejects unsafe run IDs at construction", async () => {
    const { VariationStore } = await import(
      "../../../../src/workflows/variation-generator/storage/variation-store.js"
    );

    expect(() => new VariationStore("../etc")).toThrow();
    expect(() => new VariationStore("a/b")).toThrow();
    expect(() => new VariationStore("")).toThrow();
  });
});

describe("resolveVariationRunId", () => {
  it("uses explicit runId when provided", async () => {
    const { resolveVariationRunId } = await import(
      "../../../../src/workflows/variation-generator/storage/variation-store.js"
    );

    const id = await resolveVariationRunId({
      runId: "my-explicit-id",
      name: "ignored",
      fallbackId: "fallback-uuid",
    });
    expect(id).toBe("my-explicit-id");
  });

  it("falls back to UUID when no name given", async () => {
    const { resolveVariationRunId } = await import(
      "../../../../src/workflows/variation-generator/storage/variation-store.js"
    );

    const id = await resolveVariationRunId({ fallbackId: "abc-123" });
    expect(id).toBe("abc-123");
  });

  it("slugifies name when no collision", async () => {
    const { resolveVariationRunId } = await import(
      "../../../../src/workflows/variation-generator/storage/variation-store.js"
    );

    const id = await resolveVariationRunId({
      name: "My Test Run",
      fallbackId: "abc",
    });
    expect(id).toBe("my-test-run");
  });
});
