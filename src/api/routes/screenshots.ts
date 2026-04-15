import { promises as fs } from "node:fs";
import path from "node:path";
import { Hono } from "hono";
import { SCREENSHOT_ROOT } from "../../workflows/funnel-crawl/storage/screenshot-store.js";

/**
 * Static-file route for crawl screenshots and manifests.
 *
 * Serves `{SCREENSHOT_ROOT}/{runId}/...` under `/screenshots/{runId}/...`.
 *
 * Path-traversal safety: the resolved absolute path must start with
 * `SCREENSHOT_ROOT`. Any request whose normalized path escapes the root
 * (e.g. `../../etc/passwd`) returns 404.
 *
 * The `/screenshots/*` wildcard is read-only. All files are streamed
 * via `fs.readFile` — there is no way for a client to write anything
 * on this route.
 */
export const screenshotRoutes = new Hono();

const CONTENT_TYPES: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".json": "application/json; charset=utf-8",
};

screenshotRoutes.get("/screenshots/*", async (c) => {
  const rawPath = c.req.path.replace(/^\/screenshots\/?/, "");
  if (!rawPath) {
    return c.json({ error: "Not found" }, 404);
  }

  // Normalize + resolve under SCREENSHOT_ROOT
  const decoded = decodeURIComponent(rawPath);
  const absolute = path.resolve(SCREENSHOT_ROOT, decoded);

  // Path traversal guard — the resolved path must stay inside SCREENSHOT_ROOT
  const rootWithSep = SCREENSHOT_ROOT.endsWith(path.sep)
    ? SCREENSHOT_ROOT
    : SCREENSHOT_ROOT + path.sep;
  if (absolute !== SCREENSHOT_ROOT && !absolute.startsWith(rootWithSep)) {
    return c.json({ error: "Not found" }, 404);
  }

  try {
    const stat = await fs.stat(absolute);
    if (!stat.isFile()) {
      return c.json({ error: "Not found" }, 404);
    }
  } catch {
    return c.json({ error: "Not found" }, 404);
  }

  let body: Buffer;
  try {
    body = await fs.readFile(absolute);
  } catch {
    return c.json({ error: "Not found" }, 404);
  }

  const ext = path.extname(absolute).toLowerCase();
  const contentType = CONTENT_TYPES[ext] ?? "application/octet-stream";

  // Copy the Buffer contents into a fresh ArrayBuffer so the type
  // matches Hono's expected `BodyInit` (which is not a Node Buffer).
  const arrayBuffer = body.buffer.slice(
    body.byteOffset,
    body.byteOffset + body.byteLength,
  ) as ArrayBuffer;

  c.header("Content-Type", contentType);
  c.header("Content-Length", String(body.byteLength));
  c.header("Cache-Control", "public, max-age=3600");
  return c.body(arrayBuffer);
});
