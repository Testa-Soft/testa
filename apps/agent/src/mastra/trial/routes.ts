/**
 * HTTP surface for the trial workflow: start a run, read it, resume it.
 * The resume handler rehydrates the run from Postgres by runId, so it works in
 * a process that never saw the original `start`.
 */

import type { Mastra } from '@mastra/core';
import { Hono } from 'hono';
import { z } from 'zod';
import { TRIAL_WORKFLOW_ID } from './approval-workflow.js';

const resumeBody = z.object({ approved: z.boolean(), approver: z.string().min(1) });
const startBody = z.object({
  auditId: z.string().min(1),
  pageUrl: z.string().url(),
  screenshotBase64: z.string().min(1),
});

export function createTrialRoutes(mastra: Mastra): Hono {
  const app = new Hono();
  const workflow = () => mastra.getWorkflow(TRIAL_WORKFLOW_ID);

  app.post('/mastra/trial/runs', async (c) => {
    const parsed = startBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: parsed.error.message }, 400);
    const run = await workflow().createRun();
    const result = await run.start({ inputData: parsed.data });
    return c.json({ runId: run.runId, status: result.status });
  });

  app.post('/mastra/trial/runs/:runId/resume', async (c) => {
    const parsed = resumeBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: parsed.error.message }, 400);
    const run = await workflow().createRun({ runId: c.req.param('runId') });
    const result = await run.resume({ step: 'approve', resumeData: parsed.data });
    return c.json({
      runId: run.runId,
      status: result.status,
      result: result.status === 'success' ? result.result : null,
    });
  });

  return app;
}
