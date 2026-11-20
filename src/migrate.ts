// Applies pending migrations from drizzle/. Runs before the bot starts in production, and is `npm run db:migrate` locally.
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { config } from './config.js';
import { connect } from './db/connect.js';

const { sql, db } = connect(config.databaseUrl());
try {
  await migrate(db, { migrationsFolder: 'drizzle' });
  console.log('Migrations up to date');
} finally {
  await sql.end();
}
