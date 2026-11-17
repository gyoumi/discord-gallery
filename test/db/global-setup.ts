// Creates a fresh `gallery_test` database next to the dev one and applies the migrations.
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { connect } from '../../src/db/connect.js';
import { TEST_DATABASE_URL } from './helpers.js';

export default async function setup() {
  const admin = postgres(TEST_DATABASE_URL.replace(/\/gallery_test$/, '/gallery'), { onnotice: () => {} });
  try {
    await admin`drop database if exists gallery_test with (force)`;
    await admin`create database gallery_test`;
  } catch (error) {
    throw new Error('Postgres is not reachable. Start it with `docker compose up -d`.', { cause: error });
  } finally {
    await admin.end();
  }
  const { sql, db } = connect(TEST_DATABASE_URL);
  await migrate(db, { migrationsFolder: 'drizzle' });
  await sql.end();
}
