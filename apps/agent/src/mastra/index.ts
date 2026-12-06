/**
 * Mastra bootstrap for the Testa agent (B.4+ builds workflows on this).
 *
 * Storage is Postgres (`@mastra/pg`) in its OWN schema (`MASTRA_PG_SCHEMA`,
 * default `mastra`), so Mastra's DDL never mixes with the CRO tables.
 */

import { Mastra } from '@mastra/core';
import type { Agent } from '@mastra/core/agent';
import { PostgresStore } from '@mastra/pg';

export const DEFAULT_MASTRA_SCHEMA = 'mastra';

export function createMastraStorage(connectionString: string, schemaName?: string): PostgresStore {
  const sslDisabled = /[?&]sslmode=disable\b/.test(connectionString);
  return new PostgresStore({
    id: 'testa-mastra-storage',
    connectionString,
    schemaName: schemaName ?? process.env['MASTRA_PG_SCHEMA'] ?? DEFAULT_MASTRA_SCHEMA,
    // Same TLS rule as createCroDatabase (shared/db.ts).
    ssl: sslDisabled ? false : { rejectUnauthorized: false },
  });
}

export interface TestaMastraOptions {
  readonly connectionString: string;
  readonly schemaName?: string;
  readonly agents?: Record<string, Agent>;
  // biome-ignore lint/suspicious/noExplicitAny: Mastra workflow generics are heterogeneous
  readonly workflows?: Record<string, any>;
}

export function createTestaMastra(opts: TestaMastraOptions): Mastra {
  return new Mastra({
    storage: createMastraStorage(opts.connectionString, opts.schemaName),
    ...(opts.agents ? { agents: opts.agents } : {}),
    ...(opts.workflows ? { workflows: opts.workflows } : {}),
  });
}
