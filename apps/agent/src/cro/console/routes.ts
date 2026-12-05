/**
 * Operator console routes — read-only audit/task/LLM-call inspection plus
 * a prompt-override editor.
 *
 * Surface:
 *   GET    /api/console/audits                  list recent audits
 *   GET    /api/console/audits/:id              audit summary + tasks + screenshots
 *   GET    /api/console/audits/:id/calls        every LLM call captured for this audit
 *   GET    /api/console/calls/:callId           single call (full input/output JSON)
 *   GET    /api/console/prompts                 catalog + current (override or canonical)
 *   GET    /api/console/prompts/:name           single prompt with canonical + override
 *   PUT    /api/console/prompts/:name           upsert override (body: { content })
 *   DELETE /api/console/prompts/:name           clear override (revert to canonical)
 *
 * All routes are registered behind the existing CRO auth middleware so the
 * console can stay on the same X-API-Key auth as the rest of the API.
 */

import { Hono } from "hono";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { SCREENSHOT_ROOT } from "../../workflows/funnel-crawl/storage/screenshot-store.js";
import { nameToSlug } from "../../workflows/funnel-crawl/storage/slug.js";
import {
  jobRepo,
  taskRepo,
  llmCallLogRepo,
  promptOverrideRepo,
  promptPresetRepo,
  analysisRepo,
  type Db,
} from "../shared/db.js";
import {
  listPromptDefinitions,
  getPromptDefinition,
  getPrompt,
  getCanonicalPrompt,
  refreshPromptCache,
} from "./prompt-registry.js";
import { replayCall } from "./replay.js";
import { serverError } from "../../api/middleware/error-handler.js";

interface ScreenshotsManifest {
  readonly pages?: readonly { readonly seq?: number; readonly slug?: string }[];
}

/**
 * Postgres returns TIMESTAMPTZ as text in its native format
 * (`2026-05-07 08:36:17.413707+00`) thanks to the type parsers we install in
 * shared/db.ts. Some JS Date implementations (and JSON consumers) struggle
 * with that — the offset is two chars, the fractional seconds are 6 digits,
 * and there's no `T` separator. Normalize to ISO 8601 so every console
 * client (browser, curl-piped-into-jq) sees a consistent shape.
 */
function toIso(value: string | null | undefined): string | null {
  if (!value) return null;
  // Already ISO? Cheap check: starts with YYYY-MM-DDT.
  if (/^\d{4}-\d{2}-\d{2}T/.test(value)) return value;
  // Insert the `T` separator and pad the offset to ±HH:MM if shorter.
  const withT = value.replace(" ", "T");
  const padded = withT.replace(/([+-])(\d{2})$/, "$1$2:00");
  const date = new Date(padded);
  if (Number.isNaN(date.getTime())) return value; // last-resort passthrough
  return date.toISOString();
}

function parsePresetOverrides(raw: string): Record<string, string> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof v === "string") out[k] = v;
      }
      return out;
    }
  } catch {
    // fall through
  }
  return {};
}

async function dirHasFiles(dir: string): Promise<boolean> {
  try {
    const entries = await fs.readdir(dir);
    return entries.length > 0;
  } catch {
    return false;
  }
}

/**
 * Find the screenshots directory name for an audit. Three sources, in
 * order: (1) explicit `runId` on the audit's metadata (set by the
 * orchestrator after resolveRunId), (2) `nameToSlug(metadata.name)`
 * for audits started before the runId was persisted, (3) auditId as a
 * last-resort guess.
 */
async function resolveRunIdForAudit(
  auditId: string,
  metadata: Record<string, unknown>,
): Promise<string> {
  const explicit = metadata["runId"];
  if (typeof explicit === "string" && explicit.length > 0) return explicit;

  const name = metadata["name"];
  if (typeof name === "string" && name.length > 0) {
    const slug = nameToSlug(name);
    if (await dirHasFiles(path.join(SCREENSHOT_ROOT, slug))) return slug;
    // Collision suffix from resolveRunId — try -2 through -9 quickly.
    for (let n = 2; n <= 9; n++) {
      const candidate = `${slug}-${n}`;
      if (await dirHasFiles(path.join(SCREENSHOT_ROOT, candidate))) {
        return candidate;
      }
    }
  }

  return auditId;
}

async function loadManifest(
  appUrl: string,
  auditId: string,
): Promise<ScreenshotsManifest | null> {
  // The manifest is exposed by the static screenshots route; we proxy it
  // here so the console UI gets a single API surface.
  try {
    const res = await fetch(`${appUrl}/screenshots/${auditId}/manifest.json`);
    if (!res.ok) return null;
    return (await res.json()) as ScreenshotsManifest;
  } catch {
    return null;
  }
}

interface LivePageInfo {
  readonly slug: string;
  readonly fullScreenshotUrl: string;
  readonly capturedAt: string;
  readonly sectionCount: number;
}

interface LiveCrawlProgress {
  readonly pagesCaptured: number;
  readonly latestPageAt: string | null;
  readonly pages: readonly LivePageInfo[];
}

/**
 * Best-effort live progress for a still-running crawl. Reads the audit's
 * SCREENSHOT_ROOT directory directly so colleagues see screenshots land
 * page-by-page before the manifest is finalized. Each `pages/<slug>/`
 * subdirectory is one captured page; we surface its full.jpg URL and
 * how many sections have been captured so far.
 */
async function liveCrawlProgress(
  auditId: string,
): Promise<LiveCrawlProgress | null> {
  try {
    const pagesDir = path.join(SCREENSHOT_ROOT, auditId, "pages");
    const entries = await fs.readdir(pagesDir, { withFileTypes: true });
    const pages: LivePageInfo[] = [];
    let latestMtimeMs = 0;

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const slug = entry.name;
      const fullPath = path.join(pagesDir, slug, "full.jpg");
      let capturedAtMs: number;
      try {
        const stat = await fs.stat(fullPath);
        capturedAtMs = stat.mtimeMs;
      } catch {
        // Directory exists but full.jpg not yet written — skip.
        continue;
      }
      if (capturedAtMs > latestMtimeMs) latestMtimeMs = capturedAtMs;

      // Count any section JPEGs already on disk.
      let sectionCount = 0;
      try {
        const sectionDir = path.join(pagesDir, slug, "sections");
        const sectionEntries = await fs.readdir(sectionDir);
        sectionCount = sectionEntries.filter((s) => s.endsWith(".jpg")).length;
      } catch {
        // No sections directory yet — that's fine.
      }

      pages.push({
        slug,
        fullScreenshotUrl: `/screenshots/${auditId}/pages/${slug}/full.jpg`,
        capturedAt: new Date(capturedAtMs).toISOString(),
        sectionCount,
      });
    }

    // Sort by capturedAt ascending so the UI shows them in crawl order.
    pages.sort((a, b) => a.capturedAt.localeCompare(b.capturedAt));

    return {
      pagesCaptured: pages.length,
      latestPageAt:
        latestMtimeMs > 0 ? new Date(latestMtimeMs).toISOString() : null,
      pages,
    };
  } catch {
    return null;
  }
}

export function createConsoleRoutes(
  db: Db,
  appUrl: string,
  anthropic?: Anthropic,
): Hono {
  const app = new Hono();

  // ── Audits ────────────────────────────────────────────────────────────────

  /** List recent audits for the console sidebar. */
  app.get("/api/console/audits", async (c) => {
    try {
      const limit = Number(c.req.query("limit") ?? "50");
      const r = await db.query<{
        id: string;
        type: string;
        status: string;
        step: string | null;
        error: string | null;
        metadata: string | null;
        created_at: string;
        updated_at: string;
      }>(
        `SELECT id, type, status, step, error, metadata, created_at, updated_at
           FROM jobs
          WHERE type = 'audit'
          ORDER BY created_at DESC
          LIMIT $1`,
        [Number.isFinite(limit) ? limit : 50],
      );
      const audits = r.rows.map((row) => {
        let meta: Record<string, unknown> = {};
        try {
          meta = row.metadata ? JSON.parse(row.metadata) : {};
        } catch {
          meta = {};
        }
        return {
          id: row.id,
          status: row.status,
          step: row.step,
          error: row.error,
          startUrl: meta["startUrl"] ?? null,
          name: meta["name"] ?? null,
          objective: meta["objective"] ?? null,
          createdAt: toIso(row.created_at) ?? row.created_at,
          updatedAt: toIso(row.updated_at) ?? row.updated_at,
        };
      });
      return c.json({ audits });
    } catch (err) {
      return serverError(c, err);
    }
  });

  /** Detailed audit view: tasks, manifest summary, llm-call counts. */
  app.get("/api/console/audits/:id", async (c) => {
    const id = c.req.param("id");
    try {
      const job = await jobRepo.getById(db, id);
      if (!job) return c.json({ error: "audit not found" }, 404);

      let metadata: Record<string, unknown> = {};
      try {
        metadata = job.metadata ? JSON.parse(job.metadata) : {};
      } catch {
        metadata = {};
      }
      let result: Record<string, unknown> = {};
      try {
        const parsed = job.result ? JSON.parse(job.result) : null;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          result = parsed as Record<string, unknown>;
        }
      } catch {
        // job.result is a string we couldn't parse — treat as empty so the
        // analysis-row merge below still works.
      }

      // The audit job's `result` field is only filled at completion. While
      // the audit is still running, intermediate stage outputs (competitive,
      // insights, observations) live on the `analyses` row keyed by
      // analysisId. Pull them in so the console can render stage cards as
      // each stage finishes — not only after the entire audit completes.
      const analysisId = metadata["analysisId"] as string | undefined;
      if (analysisId) {
        try {
          const raw = await analysisRepo.getById(db, analysisId);
          if (raw) {
            const analysis = JSON.parse(raw) as Record<string, unknown>;
            // Job result wins on overlapping keys (it's the post-completion
            // canonical) but for in-progress audits it's empty so analysis
            // fields surface unblocked.
            result = { ...analysis, ...result };
          }
        } catch (err) {
          // Best-effort merge — never break the response if the analysis
          // row is malformed; just log and proceed with what's on the job.
          console.warn(
            "[console] failed to merge analysis row:",
            err instanceof Error ? err.message : String(err),
          );
        }
      }

      const tasks = await taskRepo.getByJobId(db, id);
      // Screenshots aren't keyed by auditId — the orchestrator slugifies the
      // human-readable `name` ("Noreo audit" → "noreo-audit") into a runId
      // and writes screenshots there. We persist the resolved runId on the
      // metadata so the console can find them. Older audits (pre-fix) won't
      // have it on metadata; try a name-derived slug and fall back to
      // auditId if neither location has anything on disk.
      const runId = await resolveRunIdForAudit(id, metadata);
      const manifest = await loadManifest(appUrl, runId);
      // Even before the manifest is written, screenshots land on disk one
      // page at a time. Read the directory so the crawl stage card can
      // show "X pages captured so far" while it's still running.
      const liveProgress = manifest ? null : await liveCrawlProgress(runId);

      // Count LLM calls per task name so the timeline can show "5 calls" pills.
      const callCounts = await db.query<{ task_name: string | null; n: string }>(
        `SELECT task_name, COUNT(*)::text as n
           FROM llm_call_log
          WHERE audit_id = $1
          GROUP BY task_name`,
        [id],
      );
      const callsByTask: Record<string, number> = {};
      for (const row of callCounts.rows) {
        callsByTask[row.task_name ?? "_unscoped"] = Number(row.n);
      }

      // Latest LLM call per task — its started_at is the freshest evidence
      // of progress for a running stage. We use it to detect "stuck"
      // tasks: status=running but no LLM call activity in a while.
      const latestCallActivity = await db.query<{
        task_name: string | null;
        latest: string;
      }>(
        `SELECT task_name, MAX(started_at)::text as latest
           FROM llm_call_log
          WHERE audit_id = $1
          GROUP BY task_name`,
        [id],
      );
      const latestCallByTask: Record<string, string> = {};
      for (const row of latestCallActivity.rows) {
        if (row.task_name) latestCallByTask[row.task_name] = row.latest;
      }

      // Sub-jobs (e.g. roadmap jobs that descend from this audit).
      const children = await jobRepo.getByParentId(db, id);

      // Inline the latest completed roadmap child's result so the console
      // can render the full decision tree + variations without a second
      // API call. Operators want one-glance "show me what got generated".
      // Picks the most recently created roadmap child that has a result;
      // null if no roadmap has finished yet for this audit.
      let roadmap: unknown = null;
      let roadmapJobId: string | null = null;
      const sortedRoadmapChildren = children
        .filter((c) => c.type === "roadmap" && c.status === "complete" && c.result)
        .sort(
          (a, b) =>
            new Date(b.created_at).getTime() - new Date(a.created_at).getTime(),
        );
      const latestRoadmap = sortedRoadmapChildren[0];
      if (latestRoadmap?.result) {
        try {
          roadmap = JSON.parse(latestRoadmap.result);
          roadmapJobId = latestRoadmap.id;
        } catch (err) {
          console.warn(
            "[console] failed to parse roadmap child result:",
            err instanceof Error ? err.message : String(err),
          );
        }
      }

      // ── True status derivation ───────────────────────────────────────────
      // The orchestrator pings jobRepo.heartbeat() periodically while an
      // audit runs. If the heartbeat is fresh, anything still flagged
      // "running" really is running. If the heartbeat is stale (process
      // crashed, machine evicted, OOM kill before failTask could fire),
      // running tasks are zombies — we surface that as effectiveStatus.
      const STALE_AFTER_MS = 60_000;
      const now = Date.now();
      const heartbeatAt = job.heartbeat_at
        ? new Date(job.heartbeat_at).getTime()
        : null;
      const heartbeatAgeMs = heartbeatAt ? now - heartbeatAt : null;
      const jobIsStale =
        (job.status === "pending" || job.status === "running") &&
        (heartbeatAgeMs === null || heartbeatAgeMs > STALE_AFTER_MS);

      const tasksWithStatus = tasks.map((t) => {
        const startedIso = toIso(t.started_at);
        const completedIso = toIso(t.completed_at);
        const startedMs = startedIso ? new Date(startedIso).getTime() : NaN;
        const completedMs = completedIso ? new Date(completedIso).getTime() : NaN;
        const startedFinite = Number.isFinite(startedMs);
        const completedFinite = Number.isFinite(completedMs);
        const elapsedMs =
          completedFinite && startedFinite
            ? completedMs - startedMs
            : startedFinite
              ? now - startedMs
              : null;
        const lastCallIso = toIso(latestCallByTask[t.name] ?? null);
        const lastCallMs = lastCallIso ? new Date(lastCallIso).getTime() : NaN;
        const lastCallAgeMs = Number.isFinite(lastCallMs)
          ? now - lastCallMs
          : null;

        // effectiveStatus widens the persisted status with two derived states:
        //   "stale"   — task is running but the parent job already finished
        //              (its close write was lost), OR the job heartbeat has
        //              died, OR the task has been "running" >> any LLM call
        //              activity. Likely a crash/timeout that bypassed failTask
        //              or a dropped status write (e.g. background variation
        //              gen finishes but its complete() write blips).
        //   "stuck"   — task is running, job is alive, but no LLM activity
        //              for a while. Could be a long disk-only write or a
        //              real hang — surfaces a yellow warning, not red.
        let effectiveStatus: string = t.status;
        let staleReason: string | null = null;
        if (t.status === "running") {
          if (job.status === "complete" || job.status === "failed") {
            // Zombie: the job is done but this task never got closed — its
            // complete()/fail() write was lost. The work itself may well have
            // succeeded (check the logs by roadmap_id); the row just lied.
            effectiveStatus = "stale";
            staleReason = `task still 'running' but the audit is '${job.status}' — the task's status write was likely dropped`;
          } else if (jobIsStale) {
            effectiveStatus = "stale";
            staleReason = heartbeatAgeMs
              ? `audit heartbeat hasn't updated in ${Math.round(heartbeatAgeMs / 1000)}s — orchestrator likely crashed`
              : "audit has no heartbeat — orchestrator never reported progress";
          } else if (
            lastCallAgeMs !== null &&
            lastCallAgeMs > STALE_AFTER_MS &&
            (callsByTask[t.name] ?? 0) > 0
          ) {
            effectiveStatus = "stuck";
            staleReason = `last LLM call ${Math.round(lastCallAgeMs / 1000)}s ago — task may be hung`;
          } else if (elapsedMs !== null && elapsedMs > 5 * 60 * 1000) {
            effectiveStatus = "stuck";
            staleReason = `running for ${Math.round(elapsedMs / 1000)}s with no recent activity`;
          }
        }

        return {
          ...t,
          // Normalize all task timestamps so the frontend can do `new Date()`
          // arithmetic without falling into NaN territory.
          started_at: startedIso,
          completed_at: completedIso,
          created_at: toIso(t.created_at) ?? t.created_at,
          updated_at: toIso(t.updated_at) ?? t.updated_at,
          effectiveStatus,
          staleReason,
          elapsedMs,
          lastCallAt: lastCallIso,
        };
      });

      return c.json({
        id: job.id,
        type: job.type,
        status: job.status,
        step: job.step,
        error: job.error,
        metadata,
        result,
        createdAt: toIso(job.created_at) ?? job.created_at,
        updatedAt: toIso(job.updated_at) ?? job.updated_at,
        heartbeatAt: toIso(job.heartbeat_at),
        heartbeatAgeMs,
        jobIsStale,
        tasks: tasksWithStatus,
        callsByTask,
        runId,
        manifestSummary: manifest
          ? {
              pageCount: manifest.pages?.length ?? 0,
              manifestUrl: `/screenshots/${runId}/manifest.json`,
            }
          : null,
        liveCrawl: liveProgress,
        children: children.map((child) => ({
          id: child.id,
          type: child.type,
          status: child.status,
          createdAt: child.created_at,
        })),
        roadmap,
        roadmapJobId,
      });
    } catch (err) {
      return serverError(c, err);
    }
  });

  // ── LLM call log ──────────────────────────────────────────────────────────

  /** Every LLM call captured for this audit, ordered chronologically. */
  app.get("/api/console/audits/:id/calls", async (c) => {
    const id = c.req.param("id");
    try {
      const calls = await llmCallLogRepo.listByAuditId(db, id);
      // Don't ship full input/output here — those can be megabytes. Send
      // metadata only; the detail endpoint provides the heavy payload.
      const summary = calls.map((row) => ({
        id: row.id,
        op: row.op,
        provider: row.provider,
        model: row.model,
        taskName: row.task_name,
        promptName: row.prompt_name,
        outcome: row.outcome,
        error: row.error,
        durationMs: row.duration_ms,
        inputTokens: row.input_tokens,
        outputTokens: row.output_tokens,
        startedAt: row.started_at,
        inputBytes: row.input?.length ?? 0,
        outputBytes: row.output?.length ?? 0,
      }));
      return c.json({ calls: summary });
    } catch (err) {
      return serverError(c, err);
    }
  });

  /** Full input/output for a single call. */
  app.get("/api/console/calls/:callId", async (c) => {
    const callId = c.req.param("callId");
    try {
      const row = await llmCallLogRepo.getById(db, callId);
      if (!row) return c.json({ error: "call not found" }, 404);
      return c.json({
        id: row.id,
        auditId: row.audit_id,
        jobId: row.job_id,
        taskName: row.task_name,
        provider: row.provider,
        model: row.model,
        op: row.op,
        promptName: row.prompt_name,
        input: row.input,
        output: row.output,
        outcome: row.outcome,
        error: row.error,
        durationMs: row.duration_ms,
        inputTokens: row.input_tokens,
        outputTokens: row.output_tokens,
        startedAt: row.started_at,
      });
    } catch (err) {
      return serverError(c, err);
    }
  });

  // ── Prompt registry ────────────────────────────────────────────────────────

  app.get("/api/console/prompts", async (c) => {
    try {
      const overrides = await promptOverrideRepo.listAll(db);
      const overrideMap = new Map(overrides.map((o) => [o.name, o]));

      const prompts = listPromptDefinitions().map((def) => {
        const ov = overrideMap.get(def.name);
        return {
          name: def.name,
          label: def.label,
          stage: def.stage,
          description: def.description,
          canonical: def.canonical,
          override: ov?.content ?? null,
          overrideUpdatedAt: ov?.updated_at ?? null,
          overrideUpdatedBy: ov?.updated_by ?? null,
          active: getPrompt(def.name),
        };
      });
      return c.json({ prompts });
    } catch (err) {
      return serverError(c, err);
    }
  });

  app.get("/api/console/prompts/:name", async (c) => {
    const name = c.req.param("name");
    try {
      const def = getPromptDefinition(name);
      if (!def) return c.json({ error: "unknown prompt" }, 404);
      const ov = await promptOverrideRepo.getByName(db, name);
      return c.json({
        name: def.name,
        label: def.label,
        stage: def.stage,
        description: def.description,
        canonical: getCanonicalPrompt(name),
        override: ov?.content ?? null,
        overrideUpdatedAt: ov?.updated_at ?? null,
        overrideUpdatedBy: ov?.updated_by ?? null,
        active: getPrompt(name),
      });
    } catch (err) {
      return serverError(c, err);
    }
  });

  app.put("/api/console/prompts/:name", async (c) => {
    const name = c.req.param("name");
    try {
      const def = getPromptDefinition(name);
      if (!def) return c.json({ error: "unknown prompt" }, 404);
      const body = (await c.req.json()) as {
        content?: unknown;
        updatedBy?: unknown;
      };
      if (typeof body.content !== "string" || !body.content.trim()) {
        return c.json({ error: "content (string) required" }, 400);
      }
      const updatedBy =
        typeof body.updatedBy === "string" ? body.updatedBy : undefined;
      await promptOverrideRepo.upsert(db, name, body.content, updatedBy);
      // Re-warm the registry cache so subsequent LLM calls pick up the new
      // override without a server restart.
      await refreshPromptCache(db);
      return c.json({ ok: true, name, active: getPrompt(name) });
    } catch (err) {
      return serverError(c, err);
    }
  });

  app.delete("/api/console/prompts/:name", async (c) => {
    const name = c.req.param("name");
    try {
      await promptOverrideRepo.delete(db, name);
      await refreshPromptCache(db);
      return c.json({ ok: true, name, active: getPrompt(name) });
    } catch (err) {
      return serverError(c, err);
    }
  });

  // ── Presets ────────────────────────────────────────────────────────────────

  /** List all saved prompt presets. */
  app.get("/api/console/presets", async (c) => {
    try {
      const rows = await promptPresetRepo.listAll(db);
      return c.json({
        presets: rows.map((row) => ({
          id: row.id,
          name: row.name,
          description: row.description,
          overrides: parsePresetOverrides(row.overrides),
          createdAt: row.created_at,
          createdBy: row.created_by,
        })),
      });
    } catch (err) {
      return serverError(c, err);
    }
  });

  /**
   * POST /api/console/presets — snapshot the *current* override set as a
   * named preset. Body: { name, description? }. Response includes the new
   * preset id so the UI can immediately select it.
   */
  app.post("/api/console/presets", async (c) => {
    try {
      const body = (await c.req.json()) as {
        name?: unknown;
        description?: unknown;
        createdBy?: unknown;
      };
      if (typeof body.name !== "string" || !body.name.trim()) {
        return c.json({ error: "name (string) required" }, 400);
      }
      const description =
        typeof body.description === "string" ? body.description : null;
      const createdBy =
        typeof body.createdBy === "string" ? body.createdBy : undefined;

      // Snapshot the current overrides — note: this is the *persisted* set,
      // not just whatever the registry cache holds (they should match, but
      // reading from the DB is the source of truth).
      const overrides = await promptOverrideRepo.listAll(db);
      const map: Record<string, string> = {};
      for (const o of overrides) map[o.name] = o.content;

      const id = randomUUID();
      await promptPresetRepo.create(db, id, body.name, description, map, createdBy);
      return c.json({ id, name: body.name, count: Object.keys(map).length });
    } catch (err) {
      return serverError(c, err);
    }
  });

  /**
   * POST /api/console/presets/:id/apply — replace ALL current overrides with
   * the preset. Atomic: the prompt_overrides table is wiped and refilled in
   * a transaction, then the registry cache is re-warmed.
   */
  app.post("/api/console/presets/:id/apply", async (c) => {
    const id = c.req.param("id");
    try {
      const preset = await promptPresetRepo.getById(db, id);
      if (!preset) return c.json({ error: "preset not found" }, 404);
      const overrides = parsePresetOverrides(preset.overrides);
      let updatedBy: string | undefined;
      try {
        const body = (await c.req.json()) as { updatedBy?: unknown };
        if (typeof body.updatedBy === "string") updatedBy = body.updatedBy;
      } catch {
        // empty body is fine
      }
      await promptOverrideRepo.replaceAll(db, overrides, updatedBy);
      await refreshPromptCache(db);
      return c.json({
        ok: true,
        presetId: id,
        applied: Object.keys(overrides).length,
      });
    } catch (err) {
      return serverError(c, err);
    }
  });

  app.delete("/api/console/presets/:id", async (c) => {
    const id = c.req.param("id");
    try {
      await promptPresetRepo.delete(db, id);
      return c.json({ ok: true, id });
    } catch (err) {
      return serverError(c, err);
    }
  });

  // ── Replay ────────────────────────────────────────────────────────────────

  /**
   * POST /api/console/calls/:callId/replay — re-run a captured Claude call
   * with the current prompt registry (or an explicit systemOverride). Lets
   * colleagues validate a prompt edit on a real audit's data without
   * starting a fresh crawl. Persists the new call as a sibling row tagged
   * `replay.<op>` so it appears in the same audit timeline.
   */
  app.post("/api/console/calls/:callId/replay", async (c) => {
    if (!anthropic) {
      return c.json(
        {
          error:
            "replay requires Anthropic client — set ANTHROPIC_API_KEY to enable.",
        },
        503,
      );
    }
    const callId = c.req.param("callId");
    try {
      let body: { systemOverride?: string; modelOverride?: string } = {};
      try {
        body = await c.req.json();
      } catch {
        // empty body is fine — replay with the current registry
      }
      const result = await replayCall(db, anthropic, callId, body);
      return c.json(result);
    } catch (err) {
      return serverError(c, err);
    }
  });

  return app;
}
