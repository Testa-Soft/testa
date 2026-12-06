/**
 * Call replay — re-run a captured Claude call with the current prompt
 * registry (or an ad-hoc system prompt override) and persist the new
 * output as a sibling row in `llm_call_log`. Lets colleagues compare an
 * old call's output against a tuned-prompt re-run side-by-side without
 * starting a fresh audit.
 *
 * Constraints (MVP):
 *   - Only Claude calls — Gemini SDK call sites don't capture the full
 *     input payload yet, so we can't faithfully replay them.
 *   - Image-bearing calls are rejected — image bytes aren't persisted in
 *     llm_call_log (only the count is), so replay would be lossy.
 *
 * The replayed call is logged as `replay.<original.op>` with its own
 * audit_id (the original's), so the operator console naturally lists it
 * alongside the source call in the same audit timeline.
 */

import type Anthropic from '@anthropic-ai/sdk';
import { runWithLlmContext } from '../../observability/llm-context.js';
import { withLlmCall } from '../../observability/llm-instrument.js';
import { type Db, llmCallLogRepo } from '../shared/db.js';
import { getPrompt } from './prompt-registry.js';

export interface ReplayOptions {
  /** Explicit system prompt override. When omitted, the registry's current
   *  value for the call's `prompt_name` is used. */
  readonly systemOverride?: string;
  /** Override the model. Defaults to the original call's model. */
  readonly modelOverride?: string;
}

export interface ReplayResult {
  readonly originalCallId: string;
  readonly replayCallId: string;
  readonly model: string;
  readonly systemUsed: string;
  readonly outputText: string;
  readonly durationMs: number;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly stopReason: string | null;
}

interface CapturedInput {
  readonly system?: string;
  readonly prompt?: string;
  readonly schemaHint?: string;
  readonly maxTokens?: number;
  readonly imageCount?: number;
  /** Mastra/AI-SDK calls: `prompt` is already the exact user text; no JSON scaffolding. */
  readonly rawPrompt?: boolean;
  /** Mastra captures: false when the prompt was multi-turn or had tool parts. */
  readonly replayable?: boolean;
  readonly replayReason?: string;
}

function parseInput(raw: string | null): CapturedInput {
  if (!raw) return {};
  try {
    return JSON.parse(raw) as CapturedInput;
  } catch {
    return {};
  }
}

/**
 * Reconstruct the user-content text the same way `generateWithClaude` does
 * so the replayed call hits Claude with semantically identical surrounding
 * scaffolding (schema instruction + JSON-only suffix).
 */
function buildUserText(input: CapturedInput): string {
  if (input.rawPrompt) return input.prompt ?? '';
  const schemaInstruction = input.schemaHint
    ? `\n\nYou MUST respond with a single JSON object using EXACTLY this structure (no wrapper keys, no renaming):\n${input.schemaHint}`
    : '';
  return `${input.prompt ?? ''}${schemaInstruction}\n\nRespond ONLY with valid JSON matching the required schema. No markdown, no code blocks, no explanation.`;
}

export async function replayCall(
  db: Db,
  anthropic: Anthropic,
  callId: string,
  options: ReplayOptions = {},
): Promise<ReplayResult> {
  const original = await llmCallLogRepo.getById(db, callId);
  if (!original) {
    throw new Error(`call not found: ${callId}`);
  }
  if (original.provider !== 'claude') {
    throw new Error(`replay is only supported for Claude calls (this one is ${original.provider})`);
  }
  const input = parseInput(original.input);
  if (input.replayable === false) {
    throw new Error(
      `cannot replay this call: ${input.replayReason ?? 'the captured prompt is not a single user turn'}`,
    );
  }
  if (!input.prompt) {
    throw new Error(
      "captured input has no prompt — the original call site doesn't pass a serializable input yet",
    );
  }
  if ((input.imageCount ?? 0) > 0) {
    throw new Error(
      `cannot replay image-bearing calls — the ${input.imageCount} screenshot(s) aren't persisted in llm_call_log`,
    );
  }

  const systemUsed =
    options.systemOverride ??
    (original.prompt_name ? getPrompt(original.prompt_name) : (input.system ?? ''));
  if (!systemUsed) {
    throw new Error(
      'no system prompt available — call has no prompt_name and no captured input.system',
    );
  }
  const model = options.modelOverride ?? original.model;

  const userText = buildUserText(input);

  // Run inside the original audit's ambient context so the replay row
  // ends up under the same audit and surfaces in the console timeline.
  const startedAt = Date.now();
  const result = await runWithLlmContext(
    {
      auditId: original.audit_id ?? undefined,
      jobId: original.job_id ?? undefined,
      taskName: original.task_name ?? undefined,
    },
    () =>
      withLlmCall(
        {
          provider: 'claude',
          model,
          op: `replay.${original.op}`,
          ...(original.prompt_name ? { promptName: original.prompt_name } : {}),
          input: {
            system: systemUsed,
            prompt: input.prompt,
            schemaHint: input.schemaHint,
            maxTokens: input.maxTokens,
            ...(input.rawPrompt ? { rawPrompt: true } : {}),
            replayOf: callId,
          },
        },
        () =>
          anthropic.messages.create({
            model,
            max_tokens: input.maxTokens ?? 4096,
            system: systemUsed,
            messages: [{ role: 'user', content: userText }],
          }),
      ),
  );

  const durationMs = Date.now() - startedAt;
  const textBlocks = result.content.filter(
    (b): b is Anthropic.Messages.TextBlock => b.type === 'text',
  );
  const outputText = textBlocks.map((b) => b.text).join('\n');

  // The recorder has already persisted this call. Look it up by op tag so
  // the response can include its callId — colleagues can deep-link to the
  // replay's full I/O via /api/console/calls/:replayCallId.
  let replayCallId = '';
  if (original.audit_id) {
    const recent = await llmCallLogRepo.listByAuditId(db, original.audit_id);
    const found = recent
      .slice()
      .reverse()
      .find((r) => r.op === `replay.${original.op}`);
    if (found) replayCallId = found.id;
  }

  return {
    originalCallId: callId,
    replayCallId,
    model,
    systemUsed,
    outputText,
    durationMs,
    inputTokens: result.usage.input_tokens ?? null,
    outputTokens: result.usage.output_tokens ?? null,
    stopReason: result.stop_reason ?? null,
  };
}
