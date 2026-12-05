/**
 * Report the TTL status of persisted CRO artifacts.
 *
 * Answers "when will this analysis be deleted?" by computing each row's age
 * and remaining lifetime against `CRO.retentionHours` — the same value
 * `cleanupExpiredRecords` uses, imported from config rather than hardcoded, so
 * this script can never disagree with the sweep.
 *
 * Usage:
 *   npx tsx scripts/audit-ttl.ts                 # analyses + roadmaps
 *   npx tsx scripts/audit-ttl.ts --table jobs    # any TTL'd table
 *   npx tsx scripts/audit-ttl.ts --limit 50
 *
 * Reads `DATABASE_URL` and `CRO_RETENTION_HOURS` from the environment, so it
 * reflects *this* shell's config. To see what production would do, run it with
 * the same env the deployed process has.
 */
import 'dotenv/config';
import { Pool } from 'pg';
import { CRO } from '../src/config.js';

/** Tables swept by `cleanupExpiredRecords`, with the column it filters on. */
const TTL_TABLES: Readonly<Record<string, string>> = {
  analyses: 'created_at',
  roadmaps: 'created_at',
  feedback: 'timestamp',
  jobs: 'created_at',
  tasks: 'created_at',
};

function parseArgs(argv: readonly string[]): { tables: readonly string[]; limit: number } {
  const tableArg = argv[argv.indexOf('--table') + 1];
  const limitArg = argv[argv.indexOf('--limit') + 1];

  if (argv.includes('--table')) {
    if (!tableArg || !(tableArg in TTL_TABLES)) {
      throw new Error(
        `--table must be one of: ${Object.keys(TTL_TABLES).join(', ')} (got ${tableArg ?? 'nothing'})`,
      );
    }
  }

  const limit = argv.includes('--limit') ? Number(limitArg) : 20;
  if (!Number.isInteger(limit) || limit < 1) {
    throw new Error(`--limit must be a positive integer (got ${limitArg})`);
  }

  return {
    tables: argv.includes('--table') ? [tableArg as string] : ['analyses', 'roadmaps'],
    limit,
  };
}

function formatHours(h: number): string {
  if (h < 1) return `${Math.round(h * 60)}m`;
  if (h < 48) return `${h.toFixed(1)}h`;
  return `${(h / 24).toFixed(1)}d`;
}

interface TtlRow {
  readonly id: string;
  readonly created: string;
  readonly age_hours: string;
  readonly expires_at: string;
  readonly remaining_hours: string;
}

async function main(): Promise<void> {
  const { tables, limit } = parseArgs(process.argv.slice(2));

  const connectionString = process.env['DATABASE_URL'];
  if (!connectionString) throw new Error('DATABASE_URL is not set');

  const retention = CRO.retentionHours;
  const sslDisabled = /[?&]sslmode=disable\b/.test(connectionString);
  const pool = new Pool({
    connectionString,
    ssl: sslDisabled ? false : { rejectUnauthorized: false },
    connectionTimeoutMillis: 10_000,
  });

  console.log(
    `Effective retention: ${retention}h (${formatHours(retention)})` +
      `${process.env['CRO_RETENTION_HOURS'] ? ' [from CRO_RETENTION_HOURS]' : ' [default]'}`,
  );
  console.log(`Host: ${new URL(connectionString).host}`);
  console.log(
    'Note: the sweep runs at boot and hourly, so a row can outlive its cutoff by up to 1h.\n',
  );

  try {
    for (const table of tables) {
      const col = TTL_TABLES[table] as string;
      const r = await pool.query<TtlRow>(
        `SELECT id::text                                                   AS id,
                ${col}                                                     AS created,
                round(EXTRACT(EPOCH FROM (NOW() - ${col})) / 3600, 1)::text AS age_hours,
                (${col} + make_interval(hours => $1::int))                  AS expires_at,
                round(
                  EXTRACT(EPOCH FROM (${col} + make_interval(hours => $1::int) - NOW())) / 3600,
                  1
                )::text                                                     AS remaining_hours
           FROM ${table}
          ORDER BY ${col} DESC
          LIMIT $2`,
        [retention, limit],
      );

      console.log(`── ${table} (${r.rowCount} of newest ${limit}) ──`);
      if (r.rowCount === 0) {
        console.log('   (empty)\n');
        continue;
      }
      for (const row of r.rows) {
        const remaining = Number(row.remaining_hours);
        const state =
          remaining <= 0 ? 'EXPIRED — next sweep deletes it' : `${formatHours(remaining)} left`;
        console.log(
          `   ${row.id}  age=${formatHours(Number(row.age_hours))}  expires=${row.expires_at}  ${state}`,
        );
      }
      console.log();
    }
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error(`[audit-ttl] ${(err as Error).message}`);
  process.exit(1);
});
