/**
 * Condition 4: a workflow suspends for human approval and resumes from a LATER
 * HTTP call in a DIFFERENT OS process (restart), state coming only from Postgres.
 *
 * Process A (tsx): start run -> suspends at `approve` -> exits.
 * Test: asserts the persisted snapshot says suspended.
 * Process B (tsx): fresh Mastra + Hono server. POST /resume -> workflow completes.
 */

import { type ChildProcess, spawn } from 'node:child_process';
import path from 'node:path';
import { Pool } from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { createCroDatabase, llmCallLogRepo } from '../../src/cro/shared/db.js';
import { PG_URL, assertLocalPgUrl } from './helpers.js';

const AGENT_ROOT = path.resolve(import.meta.dirname, '../..');
const SCHEMA = 'mastra_b1';
const children: ChildProcess[] = [];

function spawnScript(script: string): ChildProcess {
  const child = spawn('npx', ['tsx', script], {
    cwd: AGENT_ROOT,
    env: { ...process.env, MASTRA_TRIAL_PG_URL: PG_URL, MASTRA_TRIAL_SCHEMA: SCHEMA },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  return child;
}

function waitForLine(child: ChildProcess, prefix: string, timeoutMs = 60_000): Promise<string> {
  return new Promise((resolve, reject) => {
    let buf = '';
    let err = '';
    const timer = setTimeout(
      () => reject(new Error(`timeout waiting for ${prefix}\n${err}`)),
      timeoutMs,
    );
    child.stdout?.on('data', (d: Buffer) => {
      buf += d.toString();
      const line = buf.split('\n').find((l) => l.startsWith(prefix));
      if (line) {
        clearTimeout(timer);
        resolve(line.slice(prefix.length).trim());
      }
    });
    child.stderr?.on('data', (d: Buffer) => {
      err += d.toString();
    });
    child.on('exit', (code) => {
      if (!buf.includes(prefix)) {
        clearTimeout(timer);
        reject(new Error(`exited ${code} before ${prefix}\n${buf}\n${err}`));
      }
    });
  });
}

afterAll(() => {
  for (const c of children) c.kill('SIGKILL');
});

describe.skipIf(!PG_URL)('suspend/resume across a process restart (condition 4, real PG)', () => {
  it('suspends in process A, resumes via HTTP in process B', async () => {
    assertLocalPgUrl(PG_URL);
    const pool = new Pool({ connectionString: PG_URL });
    await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);

    // Process A
    const a = spawnScript('tests/mastra/restart/phase-a.ts');
    const started = JSON.parse(await waitForLine(a, 'RESULT ')) as {
      runId: string;
      status: string;
    };
    await new Promise((r) => a.on('exit', r));
    expect(started.status).toBe('suspended');

    // State is in Postgres, not in any live process.
    const snap = await pool.query(
      `SELECT snapshot FROM ${SCHEMA}.mastra_workflow_snapshot WHERE run_id = $1`,
      [started.runId],
    );
    const snapshot = (
      typeof snap.rows[0]?.snapshot === 'string'
        ? JSON.parse(snap.rows[0].snapshot)
        : snap.rows[0]?.snapshot
    ) as { status: string; context: Record<string, { status: string }> };
    expect(snapshot.status).toBe('suspended');
    expect(snapshot.context['approve']?.status).toBe('suspended');

    // Audit-id propagation through Mastra steps: both step calls were recorded.
    process.env.DATABASE_URL = PG_URL;
    const croDb = createCroDatabase();
    const rows = await llmCallLogRepo.listByAuditId(croDb, 'b1-restart');
    expect(rows.map((r) => r.op).sort()).toEqual(['cro.generate', 'mastra.observation']);
    expect(rows.every((r) => r.audit_id === 'b1-restart' && r.outcome === 'ok')).toBe(true);
    await croDb.end();

    // Process B (new PID)
    const b = spawnScript('tests/mastra/restart/phase-b.ts');
    const port = await waitForLine(b, 'LISTENING ');
    expect(b.pid).not.toBe(a.pid);

    const res = await fetch(`http://127.0.0.1:${port}/mastra/trial/runs/${started.runId}/resume`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ approved: true, approver: 'mantas' }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string; result: { status: string; text: string } };
    expect(body.status).toBe('success');
    expect(body.result.status).toBe('approved by mantas');
    expect(body.result.text).toBe('Checkout is slow.');

    const done = await pool.query(
      `SELECT snapshot FROM ${SCHEMA}.mastra_workflow_snapshot WHERE run_id = $1`,
      [started.runId],
    );
    const final = (
      typeof done.rows[0]?.snapshot === 'string'
        ? JSON.parse(done.rows[0].snapshot)
        : done.rows[0]?.snapshot
    ) as { status: string };
    expect(final.status).toBe('success');
    await pool.end();
  }, 120_000);
});
