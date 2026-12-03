/**
 * Drizzle DB instance. Built on top of pg.Pool, lazily created from
 * DATABASE_URL the first time a query runs.
 *
 * Tests inject a pre-built drizzle handle via setDb() (see helpers/test-db.ts).
 */
import 'dotenv/config';
import pg from 'pg';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import * as schema from './schema.js';

let cached: NodePgDatabase<typeof schema> | null = null;
let cachedPool: pg.Pool | null = null;

function makePool(): pg.Pool {
  if (cachedPool) return cachedPool;
  // Bound the pool and give every checkout/query/idle-txn a ceiling. Without
  // these, one runaway query (e.g. an unbounded full-ledger gains scan) or a
  // burst of heavy dashboards exhausts the default 10 connections and every
  // other request then blocks on acquisition *forever* (no timeout) — a slow,
  // total hang rather than a fast failure. statement_timeout also caps a single
  // pathological query server-side. Migrations run on their own pool
  // (db/migrate.ts) so their long CREATE INDEX builds are unaffected. (DB-001)
  cachedPool = new pg.Pool({
    connectionString: process.env['DATABASE_URL'],
    max: Number(process.env['DB_POOL_MAX'] ?? 20),
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
    statement_timeout: Number(process.env['DB_STATEMENT_TIMEOUT_MS'] ?? 30_000),
    idle_in_transaction_session_timeout: 30_000,
  });
  cachedPool.on('error', (err) => {
    console.error('Unexpected database pool error:', err);
  });
  return cachedPool;
}

/** Inject a pre-built drizzle instance (used by integration tests on PGlite). */
export function setDb(db: NodePgDatabase<typeof schema>): void {
  cached = db;
}

/** Lazy default DB. Creates pg.Pool on first call from DATABASE_URL. */
export function getDb(): NodePgDatabase<typeof schema> {
  if (cached) return cached;
  cached = drizzle(makePool(), { schema });
  return cached;
}

export { schema };
