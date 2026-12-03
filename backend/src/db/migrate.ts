/**
 * Apply Drizzle-generated migrations against the configured DATABASE_URL.
 * Used by the `npm run migrate` script and by docker-entrypoint flows.
 *
 * Schema is the single source of truth at backend/src/db/schema.ts.
 * `npx drizzle-kit generate` regenerates the SQL files in src/db/drizzle/.
 */
import 'dotenv/config';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { sql } from 'drizzle-orm';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_FOLDER = join(__dirname, 'drizzle');

async function up(): Promise<void> {
  const pool = new pg.Pool({ connectionString: process.env['DATABASE_URL'] });
  const db = drizzle(pool);
  // uuid_generate_v4() needs the uuid-ossp extension; keep it idempotent.
  await db.execute(sql`CREATE EXTENSION IF NOT EXISTS "uuid-ossp"`);
  await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
  await pool.end();
  console.log('All migrations applied.');
}

async function down(): Promise<void> {
  const pool = new pg.Pool({ connectionString: process.env['DATABASE_URL'] });
  await pool.query(`
    DROP TABLE IF EXISTS
      category_assignments,
      categories,
      category_trees,
      rules,
      sync_status,
      transfers,
      contacts,
      token_metadata,
      wallets,
      auth_identities,
      users,
      __drizzle_migrations
    CASCADE
  `);
  await pool.end();
  console.log('All tables dropped.');
}

const command = process.argv[2];
const action = command === 'down' ? down : up;
action()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
