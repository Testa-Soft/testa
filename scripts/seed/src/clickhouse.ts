/** Minimal ClickHouse HTTP client (no deps): JSONEachRow inserts, queries, commands. */

export interface ChConfig {
  readonly url: string;
  readonly user: string;
  readonly password: string;
  readonly database: string;
}

export function chConfigFromEnv(env: NodeJS.ProcessEnv = process.env): ChConfig {
  return {
    url: (env.CLICKHOUSE_URL ?? 'http://localhost:8123').replace(/\/$/, ''),
    user: env.CLICKHOUSE_USER ?? 'default',
    password: env.CLICKHOUSE_PASSWORD ?? '',
    database: env.CLICKHOUSE_DATABASE ?? 'default',
  };
}

export const isLocal = (cfg: ChConfig): boolean =>
  /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(cfg.url);

async function post(cfg: ChConfig, query: string, body?: string): Promise<string> {
  const params = new URLSearchParams({ database: cfg.database, query });
  // Inserts go gzipped: a remote (fly proxy) bulk load is bandwidth-bound.
  const res = await fetch(`${cfg.url}/?${params}`, {
    method: 'POST',
    headers: {
      'X-ClickHouse-User': cfg.user,
      'X-ClickHouse-Key': cfg.password,
      ...(body === undefined ? {} : { 'Content-Encoding': 'gzip' }),
    },
    ...(body === undefined ? {} : { body: Bun.gzipSync(body) }),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`ClickHouse ${res.status} for "${query.slice(0, 80)}…": ${text.slice(0, 500)}`);
  }
  return text;
}

export async function insertJsonRows(
  cfg: ChConfig,
  table: string,
  rows: readonly object[],
): Promise<void> {
  if (rows.length === 0) return;
  const body = rows.map((r) => JSON.stringify(r)).join('\n');
  await post(cfg, `INSERT INTO ${table} FORMAT JSONEachRow`, body);
}

export async function queryRows<T>(cfg: ChConfig, sql: string): Promise<T[]> {
  const text = await post(cfg, `${sql} FORMAT JSONEachRow`);
  return text
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => JSON.parse(l) as T);
}

export async function command(cfg: ChConfig, sql: string): Promise<void> {
  await post(cfg, sql);
}

const intList = (xs: readonly number[]): string => xs.map((x) => Math.trunc(x)).join(',');

/** Delete earlier seeded rows for these experiments (events, items, exposures). */
export async function deleteExperiments(
  cfg: ChConfig,
  projectId: number,
  experimentIds: readonly number[],
): Promise<void> {
  const p = Math.trunc(projectId);
  const ids = intList(experimentIds);
  const sync = 'SETTINGS mutations_sync = 2';
  await command(
    cfg,
    `ALTER TABLE events DELETE WHERE project_id = ${p} AND hasAny(exp_ids, [${ids}]) ${sync}`,
  );
  await command(
    cfg,
    `ALTER TABLE event_items DELETE WHERE project_id = ${p} AND hasAny(exp_ids, [${ids}]) ${sync}`,
  );
  await command(
    cfg,
    `ALTER TABLE exposures DELETE WHERE project_id = ${p} AND experiment_id IN (${ids}) ${sync}`,
  );
}
