# A.7 — Production cutover — **PAUSE for human approval**

> Phase: A · Status: blocked · Blocked by: A.6 · **Production: owner approves before any step**

## Scope

1. Before: record the current production image (`fly releases -a testa-agent`)
   as the rollback target. The volume and Postgres are not touched;
   schema and data are unchanged by the move.
2. Scale the VM back up if real crawling is expected (`fly.toml` is
   currently `shared-cpu-1x` / 1 GB with a note to return to
   `performance-2x` / 4 GB). The owner decides.
3. Deploy `testa-agent` from this repo (A.5 command).
4. Smoke test: `/health`, then one real lead audit through the production
   marketing web on a reference site. Watch crobot prod logs for webhook or
   mirror errors.
5. **Rollback** if anything fails:
   `fly deploy -a testa-agent --image <previous image>`.
6. After a week without issues: archive `bagdaddy/testa-ai` (read-only, with a
   README pointing to `apps/agent` in `Testa-Soft/testa`).

## Done when

- A production lead audit completes on the monorepo build, and the old repo
  is archived.
