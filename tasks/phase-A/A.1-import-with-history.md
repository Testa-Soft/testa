# A.1 — Import testa-agent into `apps/agent` with history

> Phase: A · Status: blocked · Blocked by: A.0

## Scope

```sh
git subtree add --prefix=apps/agent git@github.com:bagdaddy/testa-ai.git pre-monorepo
```

- One import commit on top of the full history. No squash, so `git log` /
  `git blame` keep working under `apps/agent/`.
- Fold `.gitignore` entries into the root `.gitignore` (or keep a local one):
  `storage/`, `logs/`, `dist/`, `secrets/`, `*.db`, `*.log`, `frontend/*/dist`.
- No code changes in this commit. Build/lint integration is A.2/A.3.
- Temporarily exclude `apps/agent` from root `typecheck`/`test`/`lint`
  (a turbo filter or biome ignore) so `main` stays green between A.1 and A.3.

## Done when

- `apps/agent/` matches `pre-monorepo` byte for byte (excluding ignored files).
- `git log -- apps/agent | wc -l` shows the imported history.
- Root `pnpm -r typecheck && pnpm -r test && pnpm lint` is still green.
