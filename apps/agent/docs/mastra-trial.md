# Mastra trial (B.1): verdict

**Decision: Mastra, conditionally.** Conditions 1, 3 and 4 pass within the limits stated
below; condition 2 is PARTIAL (wiring only). No live LLM call was made in the trial. Before
any deploy, a live recorded Bedrock Converse run and a live Vertex service-account run are
required.

Versions (all pinned exactly): `@mastra/core` 1.87.0, `@mastra/pg` 1.39.0, `ai` 7.1.1,
`@ai-sdk/anthropic` 4.0.115, `@ai-sdk/amazon-bedrock` 5.0.155, `@ai-sdk/google` 4.0.133,
`@ai-sdk/google-vertex` 5.0.155. APIs were checked against the docs shipped inside
`node_modules/@mastra/core/dist/docs` and the provider `.d.ts` files, not memory.

## Verdicts

| # | Condition | Verdict | Evidence |
|---|-----------|---------|----------|
| 1 | Console prompt edit changes agent instructions at runtime, without restart on the instance that handled the edit (no cross-machine invalidation, no TTL) | PASS (single instance) | `tests/mastra/console-pg.test.ts` "condition 1": same `Agent` instance; `PUT /api/console/prompts/observation.system` on the real console router against Postgres; the system message the model receives changes from canonical to the override, and back after `DELETE`. Agent uses `instructions: () => getPrompt('observation.system')` (`src/mastra/agents.ts`). |
| 2 | Claude direct, Claude via Bedrock, Gemini via AI SDK with existing env vars | PARTIAL (wiring only, no live calls) | `tests/mastra/models.test.ts`, one test per route. Each provider gets a capturing `fetch` and we assert URL, model id and auth header: direct -> `api.anthropic.com/v1/messages` + `x-api-key` from `ANTHROPIC_API_KEY`; Bedrock (`LLM_PROVIDER=bedrock`, `BEDROCK_REGION`, `AWS_*`) -> `bedrock-runtime.eu-central-1...` `/converse`, model `eu.anthropic.<id>-v1:0` via the existing `bedrockModelId()`, SigV4 `AWS4-HMAC-SHA256`; Gemini direct (`GEMINI_API_KEY_NEW`) -> `x-goog-api-key`; Vertex Express (`GEMINI_VERTEX_API_KEY`) -> `aiplatform.googleapis.com`. Precedence reuses `resolveMode()` from `gemini.ts` (vertex-sa > express > direct). **Vertex service-account mode is wiring-only**: google-auth-library fetches its token outside our `fetch`, so the test asserts selection, model id and provider, not the request. Real-API behaviour (quotas, Converse vs InvokeModel, prompt caching) is unverified. |
| 3 | Every LLM call lands in `llm_call_log`, replayable from the console | PASS for single-turn, tool-free calls. Multi-turn and tool-call prompts are recorded but marked `replayable: false` and refused by replay; image calls are recorded but not replayable (existing limitation) | `console-pg.test.ts` "condition 3": agent call -> row with `provider=claude`, `op`, `prompt_name`, numeric `input_tokens`/`output_tokens`, `audit_id`; `POST /api/console/calls/:id/replay` produces a `replay.mastra.observation` row and sends exactly the original user text. Streaming (`agent.stream`) and failure rows (`outcome=rate_limit`) are covered too. |
| 4 | Suspend for approval, resume from a later HTTP call, survive restart | PASS | `tests/mastra/restart.test.ts` spawns two separate `tsx` processes. A starts the run, it suspends at `approve`, A exits; the test reads the Postgres snapshot (`mastra_b1.mastra_workflow_snapshot`, status `suspended`); B (new PID, fresh Mastra) serves `POST /mastra/trial/runs/:runId/resume`; the workflow finishes `success` with `approved by mantas`. |

## What was built (`apps/agent/src/mastra/`)

- `models.ts`: `createLanguageModel({family, model, op, promptName})`. Claude follows
  `LLM_PROVIDER` (direct | bedrock) through the existing `resolveAnthropicProvider`;
  Gemini follows `resolveMode()`. Fails fast with the env var name when credentials are missing.
- `recording.ts`: `wrapLanguageModel` middleware that runs every call (generate and
  stream) inside `withLlmCall`, so the global concurrency gate, metrics and the installed
  `llm_call_log` recorder all apply. It flattens the prompt into the console's
  `CapturedInput` shape and normalises AI SDK v7 nested token usage to integers (without
  this the INTEGER columns would reject the insert and the recorder would swallow it).
  Bedrock is recorded as `provider='claude'`.
- `agents.ts`: observation agent with dynamic instructions.
- `index.ts`: `createTestaMastra()` with `PostgresStore` in its own schema (`MASTRA_PG_SCHEMA`, default `mastra`).
- `trial/`: the throwaway workflow (existing `VisualAnalyst` step, Mastra agent step,
  approval suspend, finalize) and its start/resume Hono routes. B.4 can delete or replace it.

Small edits to existing code: `gemini.ts` now exports `resolveMode` and
`materializeVertexServiceAccount`; `replay.ts` honours `rawPrompt` so Mastra calls replay
without the CRO JSON-only suffix (the old behaviour is unchanged for existing rows);
`package.json` engines raised to Node >= 22.13 (required by `@mastra/core`; the Dockerfile already uses `node:22-slim`).

## Findings B.4+ must know

- **Per-step audit id.** The recorder drops rows without an `auditId`, and
  AsyncLocalStorage does not survive a resume in another process. Wrap each step body in
  `runWithLlmContext({auditId})` with the id carried in workflow input (the trial does).
- **Mastra runs DDL** in its schema on whatever `DATABASE_URL` it is given. Decide before
  deploy whether it shares the CRO database (separate schema, as built) or gets its own.
- **Bedrock API differs.** `@ai-sdk/amazon-bedrock` uses the Converse API with
  env/SigV4 credentials; the existing path uses InvokeModel via `AnthropicBedrock` with
  the AWS default credential chain. Prompt-caching controls and IAM actions
  (`bedrock:InvokeModel` vs Converse) need a live check. Instance-profile/SSO credentials
  would need a `credentialProvider`.
- **Replay fidelity.** Replay re-runs through the Anthropic client only. Gemini calls and
  screenshot calls are not replayable (pre-existing console limits).
- **Tests needing Postgres** are skipped unless `MASTRA_TRIAL_PG_URL` is set (CI stays
  green and makes no LLM calls). They ran locally against a throwaway `postgres:16`
  container: 820 of 820 tests passed with it, 814 passed and 6 skipped without it.
- **Not evaluated:** Mastra memory/RAG/evals, Mastra's own tracing exporters (the recording
  middleware was chosen because replay needs the full input, which a tracing exporter does
  not guarantee), and real-model structured output through Mastra.

- **Workflow-level proof of condition 3.** `restart.test.ts` also asserts that the real
  workflow (run in a separate process) wrote exactly two `llm_call_log` rows for its
  audit id: the existing `VisualAnalyst` call (`cro.generate`) and the Mastra agent call
  (`mastra.observation`). So `runWithLlmContext` inside a step body does propagate.
- **Streams.** See rule 4 under "Rules for B.4+"; covered by `tests/mastra/recording.test.ts`.

## Rules for B.4+

1. **Every model goes through `createLanguageModel` / `withLlmRecording`.** Mastra string
   model ids (`'anthropic/...'`), memory, scorers/evals and structured-output side models
   build their own clients and bypass the gate, metrics and `llm_call_log`. Do not use them
   unless wrapped.
2. **Trial routes (`src/mastra/trial/routes.ts`) must never be mounted without
   service-token auth.** They have none. Delete them in B.4 or put them behind the service
   token first.
3. **Implicit provider env vars.** The AI SDK providers read these on their own; keep them
   unset in deployed environments unless intended:
   `AWS_REGION`, `AWS_ENDPOINT_URL` (can redirect Bedrock traffic to another host),
   `AWS_BEARER_TOKEN_BEDROCK` (overrides SigV4), `GOOGLE_CLIENT_EMAIL`,
   `GOOGLE_PRIVATE_KEY`, `GOOGLE_PRIVATE_KEY_ID`, `GOOGLE_VERTEX_API_KEY` (silently turns
   vertex-sa into Express mode), `ANTHROPIC_BASE_URL` (redirects the Anthropic provider).
4. **Streams are bounded.** A streamed call holds the global gate slot until finish, source
   error (recorded as an error outcome), consumer cancel/abortSignal, or the total ceiling
   `MASTRA_LLM_STREAM_TIMEOUT_MS` (default 600000, recorded `timeout`). Consumer aborts are
   currently recorded with outcome `error` and error `StreamAbortedError`; they become
   `aborted` once `LlmOutcome` in `src/observability/llm-instrument.ts` gains that value.
   They log as `LLM_CALL_FAILED` and count in `llm.calls{outcome:error}` with the cancel
   reason's message, so a reason like 'fetch failed' may classify as `timeout`. Filter
   dashboards and alerts on `op:mastra.*` so consumer aborts are not read as provider failures.
5. **PG suites.** `MASTRA_TRIAL_PG_URL` must be local (`localhost`/`127.0.0.1`) and needs
   `?sslmode=disable` for a throwaway container, e.g.
   `postgres://postgres:pg@127.0.0.1:55492/postgres?sslmode=disable`.

## Lockfile

Helper scripts: `scripts/lockfile/merge-additions.mjs` (add only new entries from a
pnpm-resolved lockfile onto the original) and `scripts/lockfile/check-drift.mjs` (the
drift check below). Use them again when B.4+ add dependencies.

`pnpm add` re-resolved unrelated packages in the hand-built lockfile (transitive version
and peer-suffix drift in other importers), so the lockfile was assembled as a pure
addition: the original lockfile text is unchanged and only the new importer entries and
new package/snapshot blocks were added. Checked with a script comparing old and new:
no direct dependency changed for any importer, zero packages removed, no transitive
version lost for any importer, 110 packages added, and `pnpm install --frozen-lockfile` passes.
The gate is documented in `scripts/lockfile/README.md`: `pnpm install --lockfile-only` yields
an empty diff AND `check-drift.mjs` exits 0.
