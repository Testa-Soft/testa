# Lockfile helpers

Used when a change adds dependencies and `pnpm add` would re-resolve unrelated packages.

- `merge-additions.mjs BEFORE PNPM_RESOLVED OUT [IMPORTER=apps/agent]`
  with `NEW_DEPS='{"dependencies":["pkg"]}'` (and optional `REMOVE_DEPS`): copies only the
  new importer deps and the new `packages`/`snapshots` blocks from the pnpm-resolved
  lockfile onto BEFORE. Fails with a clear message if a section, the importer, or a dep is
  missing.
- `check-drift.mjs OLD NEW`: exits 1 and lists every difference unless NEW is OLD plus pure
  additions. It compares full entries (specifier/version, resolution/integrity, deps) and
  peer-suffixed keys exactly; nothing is stripped. Needs `yaml` (resolved normally, then
  from pnpm's hoisted `node_modules/.pnpm/node_modules`).

## Gate

A lockfile change is acceptable only when BOTH hold:

1. `pnpm install --lockfile-only` produces an empty diff (the committed lockfile is what
   pnpm would write), and
2. `node apps/agent/scripts/lockfile/check-drift.mjs <lockfile at base> pnpm-lock.yaml`
   exits 0 (nothing existing changed or disappeared).

Plus `pnpm install --frozen-lockfile` passes. Tests: `tests/mastra/lockfile-scripts.test.ts`.
