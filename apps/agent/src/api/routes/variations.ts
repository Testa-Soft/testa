import { promises as fs } from 'node:fs';
import path from 'node:path';
import { Hono } from 'hono';
import { VARIATION_ROOT } from '../../workflows/variation-generator/storage/variation-store.js';

/**
 * Static-file route for variation images and manifests.
 *
 * Serves `{VARIATION_ROOT}/{runId}/...` under `/variations/{runId}/...`.
 *
 * Same path-traversal protection as the screenshot route: the resolved
 * absolute path must start with `VARIATION_ROOT`.
 */
export const variationRoutes = new Hono();

const CONTENT_TYPES: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.json': 'application/json; charset=utf-8',
};

variationRoutes.get('/variations/*', async (c) => {
  const rawPath = c.req.path.replace(/^\/variations\/?/, '');
  if (!rawPath) {
    return c.json({ error: 'Not found' }, 404);
  }

  const decoded = decodeURIComponent(rawPath);
  const absolute = path.resolve(VARIATION_ROOT, decoded);

  // Path traversal guard
  const rootWithSep = VARIATION_ROOT.endsWith(path.sep)
    ? VARIATION_ROOT
    : VARIATION_ROOT + path.sep;
  if (absolute !== VARIATION_ROOT && !absolute.startsWith(rootWithSep)) {
    return c.json({ error: 'Not found' }, 404);
  }

  const ext = path.extname(absolute).toLowerCase();
  const isImage = ext === '.png' || ext === '.jpg' || ext === '.jpeg' || ext === '.webp';

  try {
    const stat = await fs.stat(absolute);
    if (!stat.isFile()) {
      // For images, return 202 (still generating); for other files, 404
      if (isImage) {
        c.header('Cache-Control', 'no-cache, no-store, must-revalidate');
        return c.json({ status: 'generating' }, 202);
      }
      return c.json({ error: 'Not found' }, 404);
    }
  } catch {
    // File doesn't exist yet — if it's an image, it may still be generating
    if (isImage) {
      c.header('Cache-Control', 'no-cache, no-store, must-revalidate');
      return c.json({ status: 'generating' }, 202);
    }
    return c.json({ error: 'Not found' }, 404);
  }

  let body: Buffer;
  try {
    body = await fs.readFile(absolute);
  } catch {
    return c.json({ error: 'Not found' }, 404);
  }

  const contentType = CONTENT_TYPES[ext] ?? 'application/octet-stream';

  const arrayBuffer = body.buffer.slice(
    body.byteOffset,
    body.byteOffset + body.byteLength,
  ) as ArrayBuffer;

  c.header('Content-Type', contentType);
  c.header('Content-Length', String(body.byteLength));
  c.header('Cache-Control', 'public, max-age=3600');
  return c.body(arrayBuffer);
});
