import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { config } from '../config.js';
import * as schema from './schema.js';

// Supabase's transaction pooler (port 6543) doesn't support prepared statements.
const url = config.databaseUrl();
export const sql = postgres(url, { prepare: !url.includes(':6543') });
export const db = drizzle(sql, { schema });
export type Db = typeof db;
