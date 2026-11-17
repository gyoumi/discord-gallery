import { drizzle, type PostgresJsQueryResultHKT } from 'drizzle-orm/postgres-js';
import type { PgDatabase } from 'drizzle-orm/pg-core';
import postgres from 'postgres';
import * as schema from './schema.js';

export function connect(url: string) {
  // Supabase's transaction pooler (port 6543) doesn't support prepared statements.
  const sql = postgres(url, { prepare: !url.includes(':6543'), onnotice: () => {} });
  return { sql, db: drizzle(sql, { schema }) };
}

export type Db = ReturnType<typeof connect>['db'];
/** A database or an open transaction; data functions accept either. */
export type Executor = PgDatabase<PostgresJsQueryResultHKT, typeof schema>;

/** Applies `limit` to a `$dynamic()` query, unless it's `Infinity` (every row). */
export const upTo = <Q extends { limit(n: number): Q }>(query: Q, limit: number): Q =>
  Number.isFinite(limit) ? query.limit(limit) : query;
