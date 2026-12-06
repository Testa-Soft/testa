# A.5 — Dockerfile and Fly config for the monorepo

> Phase: A · Status: blocked · Blocked by: A.2

## Scope

- Rewrite `apps/agent/Dockerfile` for a repo-root build context: install
  from the root lockfile, then `pnpm deploy --filter @testa-platform/agent`
  (or `turbo prune`) into a slim runtime stage. Keep the three build stages
  (backend, CRO frontend, console frontend) and today's runtime layout
  (`/app/storage`, `UI_DIST_DIR=/app/frontend/cro/dist`, Chromium deps).
- Move `fly.toml` to `apps/agent/fly.toml` and keep the **same app name
  (`testa-agent`), volume (`testa_agent_storage`) and env**. Add
  `apps/agent/fly.staging.toml` for A.6.
- Deploy command documented in `apps/agent/README.md`:
  `fly deploy -c apps/agent/fly.toml --dockerfile apps/agent/Dockerfile --ignorefile apps/agent/Dockerfile.dockerignore .`
  run from the repo root (`--ignorefile` keeps local secrets out of the
  remote build context; flyctl otherwise reads only the root `.dockerignore`).
- Keep `docker-compose.yml` local dev working (port 3005).

## Done when

- `docker build -f apps/agent/Dockerfile .` succeeds and the container
  serves `/health`, `/console/` and the CRO UI locally.
- Image size compared to the current production image (note it in the PR).
- **Nothing is deployed in this task.**
