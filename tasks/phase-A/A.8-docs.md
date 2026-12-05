# A.8 — Docs: repo map and agent guidance

> Phase: A · Status: blocked · Blocked by: A.3 (can land before A.7)

## Scope

- Root `CLAUDE.md`: add `apps/agent` to the "This repo" tree; in the repo
  table, mark testa-agent as moved here; note that the lead CRO audit lives
  in `apps/agent` and is production (redeploys need approval).
- `apps/agent/CLAUDE.md`: keep the existing guidance (architecture
  invariants, prompt console first). Fix paths and commands for the
  monorepo (`pnpm --filter`, the A.5 deploy command). Drop the note about
  `pnpm dev:*` being blocked by a hook if that hook doesn't apply here.
- `AGENTS.md`: point to `apps/agent/docs/architecture-invariants.md` for
  any change under `apps/agent`.
- crobot `CLAUDE.md` / `config/workflow.php` comments: update any mention of
  the old repo or path.

## Done when

- A fresh session reading the root `CLAUDE.md` knows where the audit lives
  and how to run, test and deploy it.
