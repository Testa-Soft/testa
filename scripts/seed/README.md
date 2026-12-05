# Seeder: raw v2 events from aggregate targets

`scripts/seed` turns a **spec** (per-variation visitors, step rates, AOV, item
mix, upsells, extra events) into raw v2 events whose aggregates hit those
targets exactly. The same spec drives local ClickHouse loads and full staging
seeds (crobot experiment → collector → modeler → results in the admin).

- `src/spec.ts`: the spec format, documented inline. Examples are in `examples/`.
- `run.ts`: simulate and load into one ClickHouse, then verify.
- `staging.ts`: the staging wrapper (crobot + ingest + refresh).

## Local

```sh
docker compose up -d
pnpm seed scripts/seed/examples/quiz-funnel.spec.json            # insert + verify
pnpm seed scripts/seed/examples/quiz-funnel.spec.json --replace  # delete the spec's experiments first
pnpm seed <spec> --dry-run | --out <dir>                         # plan only | JSONEachRow files
```

## Staging (end to end)

A staging spec names each experiment by `key` (stable, `[a-z0-9-]`). It lists
the experiment's crobot `goals`, and it has **no `identifier`**: crobot assigns
one. See `examples/staging-checkout.spec.json`. Staging's v2 project is
`project_id: 1` ("Staging Shop").

1. **Create the crobot experiment.** Print the commands:

   ```sh
   pnpm -s seed:staging manifest scripts/seed/examples/staging-checkout.spec.json
   ```

   Run each printed `php artisan testa:seed-experiment upsert …` on the crobot
   staging site. You can use the Forge UI → Commands, or the Forge MCP
   (`commands create` on server `testa-staging`, site `testa-staging.on-forge.com`,
   then `events log` on the "Running custom command" event to read its output).
   Save the output lines `SEED_RESULT {…}` to a file.

   The command is idempotent per `key`. It does three things:
   - creates or updates a v2 experiment with status `active`, `started_at` set to
     the spec `start`, and URL `https://seed.testa.invalid/<key>` (so no real
     traffic ever matches it);
   - adds variations and goals;
   - publishes the project config.

2. **Load the events.**

   ```sh
   pnpm seed:staging load scripts/seed/examples/staging-checkout.spec.json --resolved crobot-out.txt
   ```

   This step does the following:
   - fills in the identifiers;
   - opens a `fly proxy` to `testa-staging-clickhouse`;
   - deletes the experiment's earlier events;
   - sends the events through the staging collector's `/_ingest`, with
     backpressure so the Redis stream backlog stays under 5,000 events;
   - waits for the rows to land in ClickHouse and verifies every aggregate against the plan.

   Secrets come from `~/.config/testa-staging/secrets.env`. Production
   collectors are refused.

   For bulk or historical loads (millions of events), add `--direct`. It
   inserts straight into staging ClickHouse (gzipped, ~50k events/s) and skips
   the collector, Redis and consumer entirely; the ClickHouse MVs (exposures,
   daily rollups) still fill. Use the default path when the pipeline itself is
   under test.

3. **Compute and pull the results.** Run the printed
   `php artisan testa:seed-experiment refresh --experiment=<id>` on crobot
   staging the same way. It drops and re-sends the analytics subscription,
   which forces a modeler run even though the seeded events are backdated. It
   then waits for the summary (`analytics:sync --subscribe --wait`). The results
   show up in the admin's analytics pages.

Gotchas:

- **Purchase dedup.** The collector deduplicates purchases by `event_id` for
  10 minutes, so a reload of the same spec within 10 minutes fails loudly. Wait,
  or change `seed`.
- **Backdated events.** The modeler re-runs a running experiment only when
  newer events arrive. That is why step 3 exists.
