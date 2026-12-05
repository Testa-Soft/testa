# A.3 — Bring `apps/agent` under the repo's lint and size rules

> Phase: A · Status: blocked · Blocked by: A.2

## Scope

- Run Biome (root config, 1.9.4) over `apps/agent`. Apply only safe
  autofixes (formatting, import order). For rules that would need behaviour
  changes, add a scoped `overrides` entry for `apps/agent/**` and list each
  disabled rule with a one-line reason. No logic edits in this task.
- **File-size exemption list:** `apps/agent/LARGE_FILES.txt` lists the 15
  non-test files currently over 400 lines (the largest is
  `src/cro/orchestrator.ts`, 2,017 lines) with their current line counts.
  Add a check script (`scripts/check-file-size.ts`, run in `pnpm lint`):
  - any non-listed `.ts` file over 400 lines fails;
  - a listed file that grows past its recorded count fails;
  - a listed file now under 400 lines must be removed from the list.
- Remove `apps/agent` from the A.1 temporary exclusions.

## Done when

- Root `pnpm -r typecheck && pnpm -r test && pnpm lint` is green with
  `apps/agent` included.
- The diff contains formatting changes only (verify with `git diff -w --stat`
  plus a skim of the non-whitespace hunks).
