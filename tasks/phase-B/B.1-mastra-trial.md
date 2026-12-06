# B.1 — Mastra trial (go/no-go)

> Phase: B (Testa agent workflows, PRD 008 P0.25–P4) · Status: blocked · Blocked by: A.5 merged
> Contracts: `docs/prds/008-contracts.md`. Tags and scoring: `docs/prds/008-taxonomy-and-scoring.md`.

## Scope

Build one throwaway-but-real workflow in `apps/agent` on Mastra (`@mastra/core`, Postgres storage `@mastra/pg`) that calls an existing agent (e.g. the visual analyst on one screenshot) as a step.

Pass conditions (PRD 008 §3), each proven by a test or a recorded run:
1. A prompt edited in the operator console (DB override via `getPrompt(name)`) changes the Mastra agent's instructions at runtime without a restart (dynamic instructions).
2. Claude direct, Claude via Bedrock and Gemini all work through AI SDK providers with the existing env vars.
3. Every LLM call still lands in `llm_call_log` and can be replayed from the console.
4. A workflow suspends for a human approval and resumes from a later HTTP call, surviving a process restart.

Output: `apps/agent/docs/mastra-trial.md` with the verdict per condition and the decision: **Mastra** or **existing engine** (fallback if any condition fails). Delete the throwaway workflow if the verdict is no.

## Done when

- Verdict doc committed; if Mastra, the deps and a `src/mastra/` bootstrap stay; if not, nothing Mastra remains.
- `pnpm --filter @testa-platform/agent typecheck test` green; no real LLM calls in CI.
