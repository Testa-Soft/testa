# A.4 — CI job for `apps/agent`

> Phase: A · Status: blocked · Blocked by: A.3

## Scope

- Add a `test-agent` job to `.github/workflows/ci.yml`, in the same shape as
  `test-pixel`: install, `pnpm --filter @testa-platform/agent test`, build
  the agent and both frontends.
- Tests that need Postgres get a `postgres` service container and a
  `DATABASE_URL`. Tests that need Chromium get
  `pnpm exec playwright install --with-deps chromium` (cache it). If a test
  needs neither in practice, don't add them.
- No real LLM calls in CI: provider keys are unset, and any test that would
  call out must be mocked or skipped (list the skips in the PR).

## Done when

- CI is green on `main` with the new job, and its runtime is noted in the PR.
