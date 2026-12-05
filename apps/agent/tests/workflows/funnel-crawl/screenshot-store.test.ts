import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

// SCREENSHOT_ROOT is read at module load time (via process.env).
// We must set it BEFORE the dynamic import below, so tests use a
// sandboxed temp directory instead of the default ./storage/screenshots.
const TMP_ROOT = path.join(
  os.tmpdir(),
  `screenshot-store-test-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);
process.env["SCREENSHOT_ROOT"] = TMP_ROOT;

describe("ScreenshotStore", () => {
  beforeAll(async () => {
    await fs.mkdir(TMP_ROOT, { recursive: true });
  });

  afterAll(async () => {
    await fs.rm(TMP_ROOT, { recursive: true, force: true });
  });

  it("writes full-page screenshots under pages/{seq}-{slug}/full.jpg and returns stable API paths", async () => {
    const { ScreenshotStore, SCREENSHOT_URL_PREFIX } = await import(
      "../../../src/workflows/funnel-crawl/storage/screenshot-store.js"
    );

    const store = new ScreenshotStore("run-abc");
    await store.init();

    const buf = Buffer.from("fake-jpeg-bytes");
    const ref = await store.writeFullPage(1, "home", buf);

    expect(ref.apiPath).toBe(
      `${SCREENSHOT_URL_PREFIX}/run-abc/pages/001-home/full.jpg`,
    );
    expect(ref.relativePath).toBe("pages/001-home/full.jpg");
    expect(ref.sizeBytes).toBe(buf.byteLength);

    const written = await fs.readFile(ref.absolutePath);
    expect(written.equals(buf)).toBe(true);
    // Also confirm the file lives inside the sandbox.
    expect(ref.absolutePath.startsWith(TMP_ROOT)).toBe(true);
  });

  it("writes section screenshots under the correct nested path", async () => {
    const { ScreenshotStore } = await import(
      "../../../src/workflows/funnel-crawl/storage/screenshot-store.js"
    );

    const store = new ScreenshotStore("run-xyz");
    await store.init();

    const buf = Buffer.from("section-bytes");
    const ref = await store.writeSection(2, "quiz_step_1", 3, "hero", buf);

    expect(ref.apiPath).toBe(
      "/screenshots/run-xyz/pages/002-quiz_step_1/sections/003-hero.jpg",
    );
    expect(ref.relativePath).toBe(
      "pages/002-quiz_step_1/sections/003-hero.jpg",
    );

    const written = await fs.readFile(ref.absolutePath);
    expect(written.equals(buf)).toBe(true);
  });

  it("writes manifest.json at the run root", async () => {
    const { ScreenshotStore } = await import(
      "../../../src/workflows/funnel-crawl/storage/screenshot-store.js"
    );

    const store = new ScreenshotStore("run-m");
    await store.init();

    const manifest = { pages: [], sectionCount: 0 };
    const ref = await store.writeManifest(manifest);

    expect(ref.apiPath).toBe("/screenshots/run-m/manifest.json");

    const parsed = JSON.parse(await fs.readFile(ref.absolutePath, "utf8"));
    expect(parsed).toEqual(manifest);
  });

  it("rejects unsafe run IDs at construction", async () => {
    const { ScreenshotStore } = await import(
      "../../../src/workflows/funnel-crawl/storage/screenshot-store.js"
    );

    expect(() => new ScreenshotStore("../etc")).toThrow();
    expect(() => new ScreenshotStore("a/b")).toThrow();
    expect(() => new ScreenshotStore("")).toThrow();
  });
});
