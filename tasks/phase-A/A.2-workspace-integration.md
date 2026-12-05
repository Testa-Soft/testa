# A.2 — Make `apps/agent` a workspace package

> Phase: A · Status: blocked · Blocked by: A.1

## Scope

- Rename the package to `@testa-platform/agent` (`private: true`).
- Add the two frontends as workspace members: `apps/agent/frontend/cro`
  (`testa-cro-frontend`) and `apps/agent/frontend/console`
  (`testa-console-frontend`). Add them to `pnpm-workspace.yaml` and delete
  their own lockfiles.
- One root `pnpm-lock.yaml`. Delete `apps/agent/pnpm-lock.yaml`.
- **pnpm version:** the root CI pins 9.12.0 and the agent Dockerfile uses
  pnpm 10. Pick one for the whole repo, set it in `packageManager`, and
  update CI and Dockerfiles to match.
- **Toolchain versions:** the agent is on TypeScript 6 / vitest 4; the rest
  of the repo is on TS 5.6.3 / vitest 2.1.5. Keep per-package versions
  (pnpm allows it). Don't upgrade the rest of the repo here.
- Scripts the root expects: `typecheck` (`tsc --noEmit`, today's `lint`),
  `test` (`vitest run`), `build`. Wire them into turbo.
- `.env.example` stays in `apps/agent/`; document `DATABASE_URL`, provider
  keys and `CRO_*` envs in `apps/agent/README.md`.

## Done when

- `pnpm install --frozen-lockfile` at the root installs everything.
- `pnpm --filter @testa-platform/agent typecheck test build` pass with the
  A.0 baseline test counts.
- Both frontends build via `pnpm --filter`.
