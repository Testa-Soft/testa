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
import {
  jobRepo,
  taskRepo,
  llmCallLogRepo,
  promptOverrideRepo,
  type Db,
} from "../shared/db.js";
import {
  listPromptDefinitions,
  getPromptDefinition,
  getPrompt,
  getCanonicalPrompt,
  refreshPromptCache,
} from "./prompt-registry.js";
import { serverError } from "../../api/middleware/error-handler.js";

interface ScreenshotsManifest {
  readonly pages?: readonly { readonly seq?: number; readonly slug?: string }[];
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

export function createConsoleRoutes(db: Db, appUrl: string): Hono {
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
          createdAt: row.created_at,
          updatedAt: row.updated_at,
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
      let result: unknown = null;
      try {
        result = job.result ? JSON.parse(job.result) : null;
      } catch {
        result = job.result;
      }

      const tasks = await taskRepo.getByJobId(db, id);
      const manifest = await loadManifest(appUrl, id);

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

      // Sub-jobs (e.g. roadmap jobs that descend from this audit).
      const children = await jobRepo.getByParentId(db, id);

      return c.json({
        id: job.id,
        type: job.type,
        status: job.status,
        step: job.step,
        error: job.error,
        metadata,
        result,
        createdAt: job.created_at,
        updatedAt: job.updated_at,
        tasks,
        callsByTask,
        manifestSummary: manifest
          ? {
              pageCount: manifest.pages?.length ?? 0,
              manifestUrl: `/screenshots/${id}/manifest.json`,
            }
          : null,
        children: children.map((child) => ({
          id: child.id,
          type: child.type,
          status: child.status,
          createdAt: child.created_at,
        })),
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

  return app;
}
