/**
 * Child-process probe for `pages-survival.test.ts`. Deliberately installs NO
 * unhandledRejection handler, like the production Docker image (plain node):
 * a rejected promise nobody caught exits the process, which would kill every
 * concurrent lead audit.
 *
 * Crawls a page that polls with fetch() forever and a page whose image never
 * answers, then prints a JSON line and exits 0.
 */
import { crawlPages, removeRun, requireChromium, startFixtureSite } from '../fixture-site.js';

const page = (title: string, extra: string) =>
  `<html><head><title>${title}</title></head><body><h1>${title}</h1><p>text</p>${extra}</body></html>`;

const site = await startFixtureSite((req, res) => {
  const url = req.url ?? '/';
  if (url === '/poll-api') {
    setTimeout(() => {
      res.end('ok');
    }, 50);
    return;
  }
  if (url === '/hang-img') return; // never answers
  res.setHeader('content-type', 'text/html');
  if (url === '/poll') {
    res.end(page('poll', '<script>setInterval(()=>fetch("/poll-api"),100)</script>'));
    return;
  }
  if (url === '/hang') {
    res.end(page('hang', '<img src="/hang-img">'));
    return;
  }
  res.end(page(url, ''));
});

if (!(await requireChromium())) {
  console.log(JSON.stringify({ skipped: true }));
  process.exit(0);
}

const runId = `b2-survival-${process.pid}-${Date.now()}`;
const timeoutMs = Number(process.env['PROBE_FETCH_TIMEOUT_MS'] ?? '0') || undefined;
const results: Record<string, number> = {};
const outcomes: Record<
  string,
  { pages: number; failed: number; refused: number; skipped: number; ms: number }
> = {};
for (const p of ['/poll', '/hang']) {
  const started = Date.now();
  const snap = await crawlPages(
    site.origin,
    [p],
    `${runId}${p.replace('/', '-')}`,
    undefined,
    timeoutMs,
  );
  results[p] = snap.pages.length;
  outcomes[p] = {
    pages: snap.pages.length,
    failed: snap.failed.length,
    refused: snap.refused.length,
    skipped: snap.skipped.length,
    ms: Date.now() - started,
  };
}
// Give any late rejection from a closed context time to surface.
await new Promise((r) => setTimeout(r, 3000));
console.log(JSON.stringify({ done: true, results, outcomes }));
await site.close();
await removeRun(`${runId}-poll`);
await removeRun(`${runId}-hang`);
process.exit(0);
