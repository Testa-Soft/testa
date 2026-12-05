import { promises as fs } from "node:fs";
import path from "node:path";
import { Hono } from "hono";
import type { Context } from "hono";

/**
 * Serves the Vite-built frontend as static files with SPA fallback.
 *
 * In production the backend serves `frontend/cro/dist/` so everything
 * runs as a single process. During local dev you still use `pnpm dev`
 * in the frontend directory (Vite dev server proxies API calls).
 *
 * Path-traversal safety: resolved paths must stay inside UI_DIST_DIR.
 */

const UI_DIST_DIR = path.resolve(
  process.env["UI_DIST_DIR"] ?? "./frontend/cro/dist",
);

/**
 * The operator console is served as a separate Vite app at /console/*.
 * Built with `base: '/console/'` so the request path (post-prefix-strip)
 * maps directly onto a file under this dist directory.
 */
const CONSOLE_DIST_DIR = path.resolve(
  process.env["CONSOLE_DIST_DIR"] ?? "./frontend/console/dist",
);

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".webp": "image/webp",
};

/** Route prefixes that should NOT fall through to the SPA. */
const API_PREFIXES = ["/api/", "/screenshots/", "/workflows/", "/webhooks/", "/health"];

async function tryServeFile(
  absolute: string,
): Promise<{ body: ArrayBuffer; contentType: string; ext: string } | null> {
  try {
    const stat = await fs.stat(absolute);
    if (!stat.isFile()) return null;
  } catch {
    return null;
  }

  let raw: Buffer;
  try {
    raw = await fs.readFile(absolute);
  } catch {
    return null;
  }

  const ext = path.extname(absolute).toLowerCase();
  const contentType = CONTENT_TYPES[ext] ?? "application/octet-stream";

  const body = raw.buffer.slice(
    raw.byteOffset,
    raw.byteOffset + raw.byteLength,
  ) as ArrayBuffer;

  return { body, contentType, ext };
}

export const uiRoutes = new Hono();

async function serveFromDist(
  c: Context,
  distDir: string,
  reqPath: string,
): Promise<Response> {
  // Map "/" to "/index.html"
  const filePath = reqPath === "/" || reqPath === "" ? "/index.html" : reqPath;
  const decoded = decodeURIComponent(filePath.replace(/^\//, ""));
  const absolute = path.resolve(distDir, decoded);

  // Path traversal guard
  const rootWithSep = distDir.endsWith(path.sep) ? distDir : distDir + path.sep;
  if (absolute !== distDir && !absolute.startsWith(rootWithSep)) {
    return c.json({ error: "Not found" }, 404);
  }

  // Try serving the exact file first
  const file = await tryServeFile(absolute);
  if (file) {
    c.header("Content-Type", file.contentType);
    c.header("Content-Length", String(file.body.byteLength));
    if (file.ext !== ".html" && absolute.includes("/assets/")) {
      c.header("Cache-Control", "public, max-age=31536000, immutable");
    } else {
      c.header("Cache-Control", "no-cache");
    }
    return c.body(file.body);
  }

  // SPA fallback — serve index.html for client-side routes
  const indexPath = path.join(distDir, "index.html");
  const indexFile = await tryServeFile(indexPath);
  if (indexFile) {
    c.header("Content-Type", indexFile.contentType);
    c.header("Content-Length", String(indexFile.body.byteLength));
    c.header("Cache-Control", "no-cache");
    return c.body(indexFile.body);
  }

  return c.notFound();
}

uiRoutes.get("*", async (c: Context) => {
  const reqPath = c.req.path;

  // Never intercept API / backend routes
  if (API_PREFIXES.some((p) => reqPath.startsWith(p))) {
    return c.notFound();
  }

  // Operator console is mounted at /console/* and built with base='/console/'.
  // Strip the prefix and serve from its own dist dir so the SPA's relative
  // asset URLs (/console/assets/...) resolve correctly.
  if (reqPath === "/console" || reqPath.startsWith("/console/")) {
    const stripped = reqPath === "/console" ? "/" : reqPath.slice("/console".length);
    return serveFromDist(c, CONSOLE_DIST_DIR, stripped);
  }

  return serveFromDist(c, UI_DIST_DIR, reqPath);
});
