/**
 * Local fixture server + `pages`-mode crawl helper for the live (real
 * Chromium) tests. No network beyond loopback, no LLM.
 */
import crypto from 'node:crypto';
import { promises as fs } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import type { Browser } from 'playwright';
import { launchCookieFreeBrowser } from '../../../../src/workflows/funnel-crawl/entry/cookie-free-browser.js';
import { crawl } from '../../../../src/workflows/funnel-crawl/entry/crawl.js';
import type { Snapshot } from '../../../../src/workflows/funnel-crawl/entry/snapshot.js';
import { SCREENSHOT_ROOT } from '../../../../src/workflows/funnel-crawl/storage/screenshot-store.js';

export interface Seen {
  readonly server: string;
  readonly method: string;
  readonly url: string;
  readonly headers: http.IncomingHttpHeaders;
}

export interface FixtureSite {
  readonly origin: string;
  readonly offOrigin: string;
  readonly seen: Seen[];
  close(): Promise<void>;
}

export type Handler = (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  site: { origin: string; offOrigin: string },
) => void;

function listen(server: http.Server, host: string): Promise<string> {
  return new Promise((resolve) =>
    server.listen(0, host, () =>
      resolve(`http://${host}:${(server.address() as AddressInfo).port}`),
    ),
  );
}

/** Main site on 127.0.0.1 and an "off-site" origin on localhost. */
export async function startFixtureSite(
  handler: Handler,
  offHandler?: Handler,
): Promise<FixtureSite> {
  const seen: Seen[] = [];
  const upgraded = new Set<import('node:stream').Duplex>();
  const site = { origin: '', offOrigin: '' };
  const wrap =
    (name: string): http.RequestListener =>
    (req, res) => {
      seen.push({
        server: name,
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
      });
      if (name === 'off' && offHandler) {
        offHandler(req, res, site);
        return;
      }
      if (name === 'off') {
        res.setHeader('content-type', 'text/html');
        res.end('<html><body><h1>off-site</h1></body></html>');
        return;
      }
      handler(req, res, site);
    };
  const main = http.createServer(wrap('main'));
  const off = http.createServer(wrap('off'));
  // WebSocket handshakes are recorded too (method `WS`) and accepted, with a
  // Set-Cookie, so a leaked socket shows up as a hit.
  for (const [name, server] of [
    ['main', main],
    ['off', off],
  ] as const) {
    server.on('upgrade', (req, socket) => {
      upgraded.add(socket);
      seen.push({ server: name, method: 'WS', url: req.url ?? '', headers: req.headers });
      const accept = crypto
        .createHash('sha1')
        .update(`${String(req.headers['sec-websocket-key'])}258EAFA5-E914-47DA-95CA-C5AB0DC65B11`)
        .digest('base64');
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSet-Cookie: wsc=1; Path=/\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
    });
  }
  site.origin = await listen(main, '127.0.0.1');
  site.offOrigin = await listen(off, 'localhost');
  return {
    origin: site.origin,
    offOrigin: site.offOrigin,
    seen,
    close: async () => {
      main.closeAllConnections();
      off.closeAllConnections();
      for (const socket of upgraded) socket.destroy();
      await Promise.all(
        [main, off].map((s) => new Promise<void>((resolve) => s.close(() => resolve()))),
      );
    },
  };
}

export async function canLaunchChromium(): Promise<boolean> {
  try {
    // Pages mode needs the full Chromium (cookie-free profile), not the headless shell.
    const browser = await launchCookieFreeBrowser();
    await browser.close();
    return true;
  } catch {
    return false;
  }
}

/**
 * Gate for live-Chromium tests. Locally a missing browser skips them; in CI
 * (`CI` set) it is an error, so a broken Chromium install can never turn the
 * whole live suite into silent skips.
 */
export async function requireChromium(
  launch: () => Promise<boolean> = canLaunchChromium,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<boolean> {
  const ok = await launch();
  if (!ok && env['CI']) {
    throw new Error('Chromium cannot launch but CI is set: live crawl tests must not be skipped');
  }
  return ok;
}

/**
 * Chromium that allows one loopback origin to request another directly (the
 * "off-site" fixture host is loopback too; real third parties are not).
 */
export function launchAllowingLoopback(): Promise<Browser> {
  return launchCookieFreeBrowser([
    'LocalNetworkAccessChecks',
    'PrivateNetworkAccessPermissionPrompt',
  ]);
}

const silentLogger = { info: () => {}, warning: () => {}, error: () => {} };

export async function crawlPages(
  origin: string,
  paths: readonly string[],
  runId: string,
  maxPages?: number,
  fetchTimeoutMs?: number,
  launchBrowser?: () => Promise<Browser>,
  logger: typeof silentLogger = silentLogger,
): Promise<Snapshot> {
  const pages = paths.map((p) => `${origin}${p}`);
  const distinctVisitors = Object.fromEntries(pages.map((p) => [p, 500]));
  return crawl(
    {
      url: origin,
      mode: 'pages',
      pages,
      devices: ['desktop'],
      subject: { kind: 'project', id: 'proj_1' },
    },
    {
      logger,
      runId,
      ...(maxPages !== undefined ? { maxPages } : {}),
      ...(fetchTimeoutMs !== undefined ? { fetchTimeoutMs } : {}),
      ...(launchBrowser ? { launchBrowser } : {}),
      pageEligibility: { distinctVisitors, minDistinctVisitors: 50 },
    },
  );
}

export async function removeRun(runId: string): Promise<void> {
  await fs.rm(path.join(SCREENSHOT_ROOT, runId), { recursive: true, force: true });
}
