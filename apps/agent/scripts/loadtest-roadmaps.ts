/**
 * Roadmap load test — fires N roadmap requests at once and measures how the
 * inbox queue drains them.
 *
 * A roadmap needs an existing analysis, so this test targets ONE completed
 * audit/analysis and fans out N roadmap jobs against it. That isolates the
 * analysis queue + LLM provider gate (no crawling), which is exactly the
 * "how many roadmaps at once can we handle" question.
 *
 * What it reports:
 *   - observed max concurrent `running` (should track ANALYSIS_QUEUE_CONCURRENCY)
 *   - queue wait (enqueue → running) and run time (running → done) p50/p95
 *   - failures, with rate-limit failures called out separately
 *   - end-to-end throughput (roadmaps/min)
 *
 * Usage:
 *   BASE_URL=http://localhost:3000 \
 *   CRO_API_KEY=cro-secret-123 \
 *   ANALYSIS_ID=<id from a completed audit> \
 *   N=10 \
 *   npx tsx scripts/loadtest-roadmaps.ts
 *
 * Optional: LIKED="slug-a,slug-b" (else auto-read from the analysis),
 *           POLL_MS=1000, TIMEOUT_MS=900000.
 */

import 'dotenv/config';

const BASE_URL = (process.env['BASE_URL'] ?? 'http://localhost:3000').replace(/\/$/, '');
const API_KEY = process.env['CRO_API_KEY'] ?? 'cro-secret-123';
const ANALYSIS_ID = process.env['ANALYSIS_ID'];
const N = Math.max(1, Number(process.env['N'] ?? '10'));
const POLL_MS = Math.max(250, Number(process.env['POLL_MS'] ?? '1000'));
const TIMEOUT_MS = Math.max(60_000, Number(process.env['TIMEOUT_MS'] ?? '900000'));

if (!ANALYSIS_ID) {
  console.error('ANALYSIS_ID is required (run one audit to completion, then use its analysisId).');
  process.exit(1);
}

interface JobState {
  readonly roadmapId: string;
  enqueuedAt: number;
  firstRunningAt: number | null;
  doneAt: number | null;
  status: string;
  error: string | null;
}

const now = () => Date.now();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const pct = (xs: number[], p: number) => {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]!;
};

/** Pull liked slugs from the analysis, or fall back to LIKED env. */
async function resolveLikedSlugs(): Promise<string[]> {
  const fromEnv = process.env['LIKED']
    ?.split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (fromEnv && fromEnv.length > 0) return fromEnv;

  const res = await fetch(`${BASE_URL}/api/analyses/${ANALYSIS_ID}`);
  if (!res.ok) {
    throw new Error(
      `Cannot read analysis ${ANALYSIS_ID} (HTTP ${res.status}). Pass LIKED=... explicitly.`,
    );
  }
  const body: any = await res.json();
  const ideas: any[] = body?.result?.testIdeas ?? body?.testIdeas ?? [];
  const slugs = ideas
    .map((t) => t?.slug ?? t?.id)
    .filter(Boolean)
    .slice(0, 3);
  if (slugs.length === 0) {
    throw new Error('No test-idea slugs found on the analysis. Pass LIKED=slug-a,slug-b.');
  }
  return slugs;
}

async function enqueueRoadmap(likedSlugs: string[]): Promise<string> {
  const res = await fetch(`${BASE_URL}/api/audit/${ANALYSIS_ID}/roadmap`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-API-Key': API_KEY },
    body: JSON.stringify({ likedSlugs }),
  });
  const body: any = await res.json().catch(() => ({}));
  if (res.status !== 202 || !body?.roadmapId) {
    throw new Error(`enqueue failed (HTTP ${res.status}): ${JSON.stringify(body)}`);
  }
  return body.roadmapId;
}

async function pollJob(id: string): Promise<{ status: string; error: string | null }> {
  const res = await fetch(`${BASE_URL}/api/jobs/${id}`);
  if (!res.ok) return { status: 'unknown', error: `poll HTTP ${res.status}` };
  const body: any = await res.json();
  return { status: body?.status ?? 'unknown', error: body?.error ?? null };
}

async function main(): Promise<void> {
  const likedSlugs = await resolveLikedSlugs();
  console.log(
    `\nLoad test → ${BASE_URL}\n` +
      `  analysis:   ${ANALYSIS_ID}\n` +
      `  likedSlugs: ${likedSlugs.join(', ')}\n` +
      `  N (concurrent roadmaps): ${N}\n`,
  );

  const t0 = now();
  console.log(`Enqueuing ${N} roadmaps simultaneously…`);
  const ids = await Promise.all(
    Array.from({ length: N }, () =>
      enqueueRoadmap(likedSlugs).catch((err) => {
        console.error(`  enqueue error: ${err instanceof Error ? err.message : String(err)}`);
        return null;
      }),
    ),
  );
  const jobs: JobState[] = ids
    .filter((id): id is string => Boolean(id))
    .map((roadmapId) => ({
      roadmapId,
      enqueuedAt: t0,
      firstRunningAt: null,
      doneAt: null,
      status: 'pending',
      error: null,
    }));
  console.log(`  ${jobs.length}/${N} accepted (202).\n`);

  let maxConcurrentRunning = 0;
  const deadline = t0 + TIMEOUT_MS;

  while (now() < deadline) {
    const results = await Promise.all(
      jobs
        .filter((j) => j.doneAt === null)
        .map(async (j) => ({ j, r: await pollJob(j.roadmapId) })),
    );

    let runningNow = 0;
    for (const { j, r } of results) {
      j.status = r.status;
      j.error = r.error;
      if (r.status === 'running') {
        if (j.firstRunningAt === null) j.firstRunningAt = now();
        runningNow++;
      }
      if (r.status === 'complete' || r.status === 'failed') {
        j.doneAt = now();
        if (j.firstRunningAt === null) j.firstRunningAt = j.doneAt; // finished between polls
      }
    }
    maxConcurrentRunning = Math.max(maxConcurrentRunning, runningNow);

    const done = jobs.filter((j) => j.doneAt !== null).length;
    const pending = jobs.filter((j) => j.status === 'pending').length;
    process.stdout.write(
      `\r  t+${Math.round((now() - t0) / 1000)}s  running=${runningNow}  pending=${pending}  done=${done}/${jobs.length}  (peak running=${maxConcurrentRunning})   `,
    );

    if (done === jobs.length) break;
    await sleep(POLL_MS);
  }

  const wallMs = now() - t0;
  const succeeded = jobs.filter((j) => j.status === 'complete');
  const failed = jobs.filter((j) => j.status === 'failed');
  const rateLimited = failed.filter((j) =>
    /rate|429|too many|quota|resource_exhausted/i.test(j.error ?? ''),
  );
  const stillOpen = jobs.filter((j) => j.doneAt === null);

  const queueWaits = jobs
    .filter((j) => j.firstRunningAt !== null)
    .map((j) => j.firstRunningAt! - j.enqueuedAt);
  const runTimes = jobs
    .filter((j) => j.firstRunningAt !== null && j.doneAt !== null)
    .map((j) => j.doneAt! - j.firstRunningAt!);

  console.log(`\n\n──────── RESULTS ────────`);
  console.log(`  wall clock:            ${(wallMs / 1000).toFixed(1)}s`);
  console.log(
    `  peak concurrent running: ${maxConcurrentRunning}   ← compare to ANALYSIS_QUEUE_CONCURRENCY`,
  );
  console.log(`  succeeded:             ${succeeded.length}/${jobs.length}`);
  console.log(`  failed:                ${failed.length}  (rate-limited: ${rateLimited.length})`);
  if (stillOpen.length) console.log(`  still open at timeout:  ${stillOpen.length}`);
  console.log(
    `  queue wait  p50/p95:   ${(pct(queueWaits, 50) / 1000).toFixed(1)}s / ${(pct(queueWaits, 95) / 1000).toFixed(1)}s`,
  );
  console.log(
    `  run time    p50/p95:   ${(pct(runTimes, 50) / 1000).toFixed(1)}s / ${(pct(runTimes, 95) / 1000).toFixed(1)}s`,
  );
  if (succeeded.length > 0) {
    console.log(
      `  throughput:            ${(succeeded.length / (wallMs / 60000)).toFixed(1)} roadmaps/min`,
    );
  }
  if (rateLimited.length > 0) {
    console.log(
      `\n  ⚠ Provider rate limits hit — lower GEMINI_GLOBAL_CONCURRENCY / ANTHROPIC_GLOBAL_CONCURRENCY,\n    or lower ANALYSIS_QUEUE_CONCURRENCY, and re-run.`,
    );
  }
  for (const j of failed.slice(0, 5)) {
    console.log(`    ✗ ${j.roadmapId}: ${(j.error ?? '').slice(0, 160)}`);
  }
  console.log('');
}

main().catch((err) => {
  console.error(err instanceof Error ? err.stack : String(err));
  process.exit(1);
});
