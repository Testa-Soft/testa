/**
 * Bridge between the observability layer (`withLlmCall`) and the CRO
 * Postgres `llm_call_log` table.
 *
 * Registered once at CRO module bootstrap via `installLlmCallRecorder(db)`.
 * Every subsequent withLlmCall — anywhere in the codebase — writes a row
 * when the call's context carries an `auditId`. Calls without an auditId
 * are skipped to keep the table focused on debuggable audit runs.
 *
 * Side-effect-only: never throws into the request path. Recorder errors
 * are absorbed by withLlmCall's wrapper.
 */

import { randomUUID } from 'node:crypto';
import { createLogger } from '../../logger.js';
import {
  type LlmCallRecord,
  type LlmCallRecorder,
  setLlmCallRecorder,
} from '../../observability/llm-instrument.js';
import { type Db, llmCallLogRepo } from '../shared/db.js';

const log = createLogger('llm-recorder');

/** Cap each persisted JSON column so a giant payload can't bloat the table. */
const MAX_BYTES = 256 * 1024; // 256 KB

/**
 * Best-effort serialization. Anthropic / Gemini SDK responses are plain
 * objects so JSON.stringify works; circular refs are unlikely here but we
 * fall back to String() to be safe.
 */
function safeStringify(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  try {
    const s = typeof value === 'string' ? value : JSON.stringify(value);
    if (s.length > MAX_BYTES) {
      return s.slice(0, MAX_BYTES) + `\n…[truncated, original ${s.length} bytes]`;
    }
    return s;
  } catch {
    try {
      return String(value).slice(0, MAX_BYTES);
    } catch {
      return null;
    }
  }
}

function buildRecorder(db: Db): LlmCallRecorder {
  return async (record: LlmCallRecord) => {
    // Skip calls that aren't tied to an audit — those are sandbox/dev runs
    // we don't want filling the operator console.
    if (!record.ctx.auditId) return;

    const errorMessage =
      record.error instanceof Error
        ? record.error.message
        : record.error
          ? String(record.error)
          : null;

    try {
      await llmCallLogRepo.insert(db, {
        id: randomUUID(),
        auditId: record.ctx.auditId,
        jobId: record.ctx.jobId ?? null,
        taskName: record.ctx.taskName ?? null,
        provider: record.ctx.provider,
        model: record.ctx.model,
        op: record.ctx.op,
        promptName: record.ctx.promptName ?? null,
        input: safeStringify(record.ctx.input),
        output: safeStringify(record.output),
        outcome: record.outcome,
        error: errorMessage,
        durationMs: record.durationMs,
        inputTokens: record.inputTokens ?? null,
        outputTokens: record.outputTokens ?? null,
      });
    } catch (err) {
      // Swallow: persistence failure must not break the request path.
      // withLlmCall already log-warns its own catch, but a DB-specific
      // diagnostic is more actionable here.
      log.warn(
        {
          err: err instanceof Error ? err.message : String(err),
          op: record.ctx.op,
          auditId: record.ctx.auditId,
        },
        'llm call insert failed',
      );
    }
  };
}

export function installLlmCallRecorder(db: Db): void {
  setLlmCallRecorder(buildRecorder(db));
}
