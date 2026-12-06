/**
 * Post-deploy check for `pages` mode: can the cookie-free Chromium launch, and
 * does it really refuse cookies? Run as `testa check-browser` (exit code 1 on
 * failure). Deliberately not part of boot: the lead audit must start without it.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Browser } from 'playwright';
import { launchCookieFreeBrowser } from './cookie-free-browser.js';

export interface SelfTestResult {
  readonly ok: boolean;
  readonly detail: string;
}

/** A loopback server that answers every request with a Set-Cookie. */
function startCookieServer(): Promise<http.Server> {
  const server = http.createServer((_req, res) => {
    res.setHeader('set-cookie', 'selftest=1; Path=/');
    res.setHeader('content-type', 'text/html');
    res.end('<html><body>self-test</body></html>');
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

export async function runBrowserSelfTest(
  launch: () => Promise<Browser> = launchCookieFreeBrowser,
): Promise<SelfTestResult> {
  let browser: Browser | undefined;
  let server: http.Server | undefined;
  try {
    browser = await launch();
    server = await startCookieServer();
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
    const stored = await context.cookies();
    await context.close();
    if (stored.length > 0) {
      return { ok: false, detail: 'browser accepts cookies: the cookie block is not in effect' };
    }
    return {
      ok: true,
      detail: `cookie-free Chromium ${browser.version()} launched, cookies refused`,
    };
  } catch (error) {
    return {
      ok: false,
      detail: `cookie-free Chromium failed to launch: ${error instanceof Error ? error.message : String(error)}`,
    };
  } finally {
    await browser?.close().catch(() => {});
    server?.closeAllConnections();
    server?.close();
  }
}
