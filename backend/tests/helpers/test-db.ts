/**
 * In-memory Postgres for integration tests, powered by PGlite (WASM build of
 * real PostgreSQL). PGlite implements the wire protocol, so Drizzle's pg
 * adapter and the legacy raw-SQL helpers in pool.ts both work on top of the
 * same instance.
 *
 * Drizzle-generated migrations from src/db/drizzle are applied verbatim.
 */
import { PGlite } from '@electric-sql/pglite';
import { uuid_ossp } from '@electric-sql/pglite/contrib/uuid_ossp';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/pglite';
import { setDb } from '../../src/db/db.js';
import * as schema from '../../src/db/schema.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = join(__dirname, '..', '..', 'src', 'db', 'drizzle');

export async function setupTestDb(): Promise<void> {
  const pglite = new PGlite({ extensions: { uuid_ossp, pg_trgm } });
  await pglite.waitReady;

  // Enable the extension our schema's uuid_generate_v4() relies on. pg_trgm is
  // created by migration 0022 (CREATE EXTENSION) — registering it here lets
  // that statement succeed so tests exercise the same trigram indexes as prod.
  await pglite.exec(`CREATE EXTENSION IF NOT EXISTS "uuid-ossp";`);

  // Apply Drizzle-generated migrations.
  if (existsSync(MIGRATIONS_DIR)) {
    const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
    for (const file of files) {
      const sql = readFileSync(join(MIGRATIONS_DIR, file), 'utf-8');
      // Drizzle delimits multi-statement migrations with --> statement-breakpoint.
      for (const stmt of sql.split('--> statement-breakpoint')) {
        const trimmed = stmt.trim();
        if (trimmed.length === 0) continue;
        await pglite.exec(trimmed);
      }
    }
  }

  setDb(drizzle(pglite, { schema }) as unknown as never);
}
