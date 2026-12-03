# Activity Log Implementation Plan

**Goal:** A per-user Activity Log tab in Settings that surfaces sanitized sync/prices/DeFi events so a client can self-diagnose and attach the log to a support ticket.

**Architecture:** A typed event dictionary (`clientLog`) turns discriminated-union events into client-safe `{ level, message, context }` rows in a new Postgres `app_logs` table — never raw `console.*`, so vendor names and secrets cannot leak. The sync orchestrator (which already holds `userId`) emits events; adapters are untouched. A JWT-guarded `/api/logs` route reads only the caller's rows; a new `LogsTab.vue` renders them with Copy/Download.

**Tech Stack:** TypeScript (strict, `noUncheckedIndexedAccess`), Express + Zod, Drizzle ORM, Postgres 16, Vue 3 + Pinia, vitest.

## Global Constraints

- TS strict + `noUncheckedIndexedAccess`. Zod on every input boundary. Drizzle helpers (`eq`, `and`, `desc`, `lt`, `inArray`) over raw SQL.
- Comments: single-line, only for non-obvious WHY. Russian in user-facing chat; English in code/commits/docs.
- No `font-style: italic` anywhere in CSS (user removed it deliberately).
- Client-facing log messages MUST NOT contain vendor brand strings (`Helius`, `DefiLlama`, `coins.llama.fi`, `helius.xyz`) or secret-shaped substrings. Use neutral role labels: `history` → "transaction history provider", `prices` → "price data provider". DeFi protocol names (Kamino/Meteora/Jupiter) are allowed (already public in the UI).
- All `/api/logs` reads/writes are strictly scoped `where user_id = req.auth.userId`. No cross-user or operator-wide access.
- New migration is `0027_app_logs` (latest on disk is `0026`; the "0015" note in docs/context.md is stale). Update `meta/_journal.json` with `version: "7"` and a `when` greater than `1782086400000`.
- Retention env: `APP_LOGS_RETENTION_DAYS` (default 30). Lazy cleanup on ~every 100th insert.
- Commit straight to master (no feature branch). Run `npm run typecheck --workspace=backend` + relevant tests before each commit.

---

### Task 1: Migration + schema for `app_logs`

**Files:**
- Create: `backend/src/db/drizzle/0027_app_logs.sql`
- Modify: `backend/src/db/drizzle/meta/_journal.json` (append entry)
- Modify: `backend/src/db/schema.ts` (append table + types, near other table defs / the type-export block at the tail)

**Interfaces:**
- Consumes: nothing.
- Produces: `appLogs` Drizzle table with columns `id, userId, walletId, level, eventKind, message, context, createdAt`; types `AppLog`, `NewAppLog`.

- [ ] **Step 1: Write the migration SQL**

Create `backend/src/db/drizzle/0027_app_logs.sql`:

```sql
-- Per-user activity log surfaced in Settings → Activity Log (TASK.md #3).
-- Client-facing, sanitized sync/prices/DeFi events for self-service support
-- tickets. Rows are written only from the sync orchestrator via clientLog();
-- retention is time-based (APP_LOGS_RETENTION_DAYS, default 30) and swept
-- lazily on write. Read path is strictly per-user.
CREATE TABLE IF NOT EXISTS "app_logs" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "wallet_id" uuid REFERENCES "wallets"("id") ON DELETE SET NULL,
  "level" text NOT NULL,
  "event_kind" text NOT NULL,
  "message" text NOT NULL,
  "context" jsonb,
  "created_at" timestamptz NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS "app_logs_user_created_idx"
  ON "app_logs" ("user_id", "created_at" DESC);
```

- [ ] **Step 2: Append the journal entry**

In `backend/src/db/drizzle/meta/_journal.json`, append to the `entries` array (after the `0026_label_encryption` object — add a comma to it):

```json
    { "idx": 27, "version": "7", "when": 1782172800000, "tag": "0027_app_logs", "breakpoints": true }
```

- [ ] **Step 3: Add the Drizzle table + types to schema.ts**

Append near the other `pgTable` definitions in `backend/src/db/schema.ts` (use the existing `pgTable`, `uuid`, `text`, `jsonb`, `timestamp`, `index` imports already in the file):

```ts
export const appLogs = pgTable(
  'app_logs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    // Nullable so a log line outlives the wallet it referred to.
    walletId: uuid('wallet_id').references(() => wallets.id, { onDelete: 'set null' }),
    level: text('level').notNull(), // 'info' | 'warn' | 'error'
    eventKind: text('event_kind').notNull(), // discriminator from the event dictionary
    message: text('message').notNull(), // already client-safe
    context: jsonb('context'), // safe fields only (walletId, signature, counters)
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    userCreatedIdx: index('app_logs_user_created_idx').on(t.userId, t.createdAt.desc()),
  }),
);
```

And in the type-export block at the tail:

```ts
export type AppLog = typeof appLogs.$inferSelect;
export type NewAppLog = typeof appLogs.$inferInsert;
```

- [ ] **Step 4: Apply the migration to the running dev DB**

Run: `npm run migrate`
Expected: output shows `0027_app_logs` applied, no error. (Per the user's standing preference, migrate the real running dev DB, not a throwaway.)

- [ ] **Step 5: Typecheck**

Run: `npm run typecheck --workspace=backend`
Expected: PASS (no errors).

- [ ] **Step 6: Commit**

```bash
git add backend/src/db/drizzle/0027_app_logs.sql backend/src/db/drizzle/meta/_journal.json backend/src/db/schema.ts
git commit -m "feat(logs): app_logs table + migration"
```

---

### Task 2: Event dictionary + `renderLogEvent` (core safety unit)

**Files:**
- Create: `backend/src/services/activity-log.ts`
- Test: `backend/tests/activity-log-dictionary.test.ts`

**Interfaces:**
- Consumes: nothing (pure functions).
- Produces:
  - `type ProviderRole = 'history' | 'prices'`
  - `type SafeReason = 'rate_limited' | 'provider_unavailable' | 'internal'`
  - `type LogEvent` (discriminated union, see code)
  - `renderLogEvent(event: LogEvent): { level: 'info' | 'warn' | 'error'; eventKind: string; message: string }`

This task is pure (no DB) so it can be fully unit-tested. Task 3 wires it to the table.

- [ ] **Step 1: Write the failing test**

Create `backend/tests/activity-log-dictionary.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import { renderLogEvent, type LogEvent } from '../src/services/activity-log.js';

const ALL_EVENTS: LogEvent[] = [
  { kind: 'sync_started', wallet: 'Main wallet' },
  { kind: 'sync_completed', transfersFound: 120, newTransfers: 8 },
  { kind: 'sync_failed', reason: 'internal' },
  { kind: 'provider_rate_limited', provider: 'prices', droppedCount: 3 },
  { kind: 'provider_rate_limited', provider: 'history', droppedCount: 0 },
  { kind: 'provider_unavailable', provider: 'history' },
  { kind: 'provider_unavailable', provider: 'prices' },
  { kind: 'defi_unavailable', protocol: 'Kamino' },
  { kind: 'drift_detected', driftSol: 0.12 },
  { kind: 'prices_missing', count: 5 },
];

describe('renderLogEvent', () => {
  it('maps each event to a level + message', () => {
    expect(renderLogEvent({ kind: 'sync_completed', transfersFound: 120, newTransfers: 8 }))
      .toEqual({
        level: 'info',
        eventKind: 'sync_completed',
        message: 'Sync finished — 120 transfers scanned, 8 new',
      });
    expect(renderLogEvent({ kind: 'provider_rate_limited', provider: 'prices', droppedCount: 3 }).message)
      .toBe('Price data provider was rate-limited; 3 prices will retry on next sync');
    expect(renderLogEvent({ kind: 'provider_rate_limited', provider: 'history', droppedCount: 0 }).message)
      .toBe('Transaction history provider was rate-limited; sync will resume on next run');
    expect(renderLogEvent({ kind: 'sync_failed', reason: 'internal' }).level).toBe('error');
  });

  it('NEVER leaks a vendor brand or secret-shaped string in any message', () => {
    const banned = [/helius/i, /defillama/i, /llama\.fi/i, /helius\.xyz/i, /api[_-]?key/i, /bearer /i];
    for (const ev of ALL_EVENTS) {
      const { message } = renderLogEvent(ev);
      for (const re of banned) {
        expect(re.test(message), `"${message}" matched ${re}`).toBe(false);
      }
    }
  });

  it('uses the protocol name for DeFi (public in the UI)', () => {
    expect(renderLogEvent({ kind: 'defi_unavailable', protocol: 'Kamino' }).message)
      .toBe('Kamino positions could not be loaded this time');
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npm test --workspace=backend -- tests/activity-log-dictionary.test.ts`
Expected: FAIL — `renderLogEvent` not found / module missing.

- [ ] **Step 3: Write the dictionary module**

Create `backend/src/services/activity-log.ts`:

```ts
// Client-facing activity log dictionary. Events are a typed discriminated union;
// renderLogEvent turns each into a sanitized { level, message } built from a
// template — never from a raw error/URL/key — so vendor brands and secrets
// cannot leak by construction.
//
// Provider role → vendor (for support, NOT shown to clients):
//   history = Helius (wallet history / RPC)
//   prices  = DefiLlama (historical / current prices)
// DeFi protocol names are intentionally shown — they're already public in the UI.

export type ProviderRole = 'history' | 'prices';
export type SafeReason = 'rate_limited' | 'provider_unavailable' | 'internal';
export type LogLevel = 'info' | 'warn' | 'error';

export type LogEvent =
  | { kind: 'sync_started'; wallet: string }
  | { kind: 'sync_completed'; transfersFound: number; newTransfers: number }
  | { kind: 'sync_failed'; reason: SafeReason }
  | { kind: 'provider_rate_limited'; provider: ProviderRole; droppedCount: number }
  | { kind: 'provider_unavailable'; provider: ProviderRole }
  | { kind: 'defi_unavailable'; protocol: 'Kamino' | 'Meteora' | 'Jupiter' }
  | { kind: 'drift_detected'; driftSol: number }
  | { kind: 'prices_missing'; count: number };

const ROLE_LABEL: Record<ProviderRole, string> = {
  history: 'Transaction history provider',
  prices: 'Price data provider',
};

export function renderLogEvent(event: LogEvent): {
  level: LogLevel;
  eventKind: string;
  message: string;
} {
  switch (event.kind) {
    case 'sync_started':
      return { level: 'info', eventKind: event.kind, message: `Sync started for wallet ${event.wallet}` };
    case 'sync_completed':
      return {
        level: 'info',
        eventKind: event.kind,
        message: `Sync finished — ${event.transfersFound} transfers scanned, ${event.newTransfers} new`,
      };
    case 'sync_failed':
      return { level: 'error', eventKind: event.kind, message: `Sync could not complete (${event.reason})` };
    case 'provider_rate_limited':
      return {
        level: 'warn',
        eventKind: event.kind,
        message:
          event.provider === 'prices'
            ? `${ROLE_LABEL.prices} was rate-limited; ${event.droppedCount} prices will retry on next sync`
            : `${ROLE_LABEL.history} was rate-limited; sync will resume on next run`,
      };
    case 'provider_unavailable':
      return {
        level: event.provider === 'history' ? 'error' : 'warn',
        eventKind: event.kind,
        message:
          event.provider === 'history'
            ? `${ROLE_LABEL.history} is temporarily unavailable`
            : `${ROLE_LABEL.prices} is temporarily unavailable; some prices are missing`,
      };
    case 'defi_unavailable':
      return {
        level: 'warn',
        eventKind: event.kind,
        message: `${event.protocol} positions could not be loaded this time`,
      };
    case 'drift_detected':
      return {
        level: 'warn',
        eventKind: event.kind,
        message: `Reconstructed balance differs from on-chain by ${event.driftSol} SOL — a resync may help`,
      };
    case 'prices_missing':
      return {
        level: 'warn',
        eventKind: event.kind,
        message: `${event.count} transfers have no price yet — they will retry on the next sync`,
      };
  }
}
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `npm test --workspace=backend -- tests/activity-log-dictionary.test.ts`
Expected: PASS (3 tests).

- [ ] **Step 5: Typecheck + commit**

Run: `npm run typecheck --workspace=backend`
Expected: PASS.

```bash
git add backend/src/services/activity-log.ts backend/tests/activity-log-dictionary.test.ts
git commit -m "feat(logs): typed event dictionary with sanitized messages"
```

---

### Task 3: `clientLog` writer + lazy retention

**Files:**
- Modify: `backend/src/services/activity-log.ts` (add the writer)
- Test: `backend/tests/activity-log-writer.test.ts`

**Interfaces:**
- Consumes: `renderLogEvent`, `LogEvent` (Task 2); `appLogs` table (Task 1); `getDb()`.
- Produces: `clientLog(userId: string, walletId: string | null, event: LogEvent): Promise<void>` — inserts one row; lazily sweeps rows older than `APP_LOGS_RETENTION_DAYS` on ~every 100th insert. Best-effort: a DB error is swallowed (logging must never break a sync).

- [ ] **Step 1: Write the failing test**

Create `backend/tests/activity-log-writer.test.ts`:

```ts
import { describe, it, expect, beforeEach } from 'vitest';
import { lt } from 'drizzle-orm';
import { setupTestDb } from './helpers/test-db.js';
import { getDb } from '../src/db/db.js';
import { users, wallets, appLogs } from '../src/db/schema.js';
import { clientLog, _resetLogInsertCounterForTests } from '../src/services/activity-log.js';

let userId = '';
let walletId = '';

beforeEach(async () => {
  await setupTestDb();
  _resetLogInsertCounterForTests();
  const db = getDb();
  const [u] = await db.insert(users).values({ email: 'log@example.com', passwordHash: 'x' }).returning();
  userId = u!.id;
  const [w] = await db
    .insert(wallets)
    .values({ userId, address: 'Aaa', label: 'Main wallet', color: 'slate' })
    .returning();
  walletId = w!.id;
});

describe('clientLog', () => {
  it('writes exactly one row with the rendered level/message/kind', async () => {
    await clientLog(userId, walletId, { kind: 'sync_completed', transfersFound: 10, newTransfers: 2 });
    const db = getDb();
    const rows = await db.select().from(appLogs);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      userId,
      walletId,
      level: 'info',
      eventKind: 'sync_completed',
      message: 'Sync finished — 10 transfers scanned, 2 new',
    });
  });

  it('accepts a null walletId (user-scoped event)', async () => {
    await clientLog(userId, null, { kind: 'prices_missing', count: 4 });
    const db = getDb();
    const rows = await db.select().from(appLogs);
    expect(rows[0]!.walletId).toBeNull();
  });

  it('sweeps rows older than the retention window on the sweep tick', async () => {
    const db = getDb();
    // Seed an ancient row directly.
    await db.insert(appLogs).values({
      userId, walletId, level: 'info', eventKind: 'sync_started', message: 'old',
      createdAt: new Date(Date.now() - 90 * 24 * 3600 * 1000),
    });
    // Force the next write to be a sweep tick.
    process.env['APP_LOGS_SWEEP_EVERY'] = '1';
    _resetLogInsertCounterForTests();
    await clientLog(userId, walletId, { kind: 'sync_started', wallet: 'Main wallet' });
    const remaining = await db.select().from(appLogs).where(lt(appLogs.createdAt, new Date(Date.now() - 60 * 24 * 3600 * 1000)));
    expect(remaining).toHaveLength(0); // ancient row swept
    delete process.env['APP_LOGS_SWEEP_EVERY'];
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npm test --workspace=backend -- tests/activity-log-writer.test.ts`
Expected: FAIL — `clientLog` / `_resetLogInsertCounterForTests` not exported.

- [ ] **Step 3: Add the writer to activity-log.ts**

Append to `backend/src/services/activity-log.ts`:

```ts
import { lt } from 'drizzle-orm';
import { getDb } from '../db/db.js';
import { appLogs } from '../db/schema.js';

// Module-level insert counter drives the lazy retention sweep — every Nth write
// (APP_LOGS_SWEEP_EVERY, default 100) deletes rows past the retention window.
// No cron/background timer; the sweep piggybacks on write traffic.
let insertCount = 0;

/** Test seam — reset the counter between cases. */
export function _resetLogInsertCounterForTests(): void {
  insertCount = 0;
}

export async function clientLog(
  userId: string,
  walletId: string | null,
  event: LogEvent,
  context?: Record<string, unknown>,
): Promise<void> {
  const { level, eventKind, message } = renderLogEvent(event);
  try {
    const db = getDb();
    await db.insert(appLogs).values({
      userId,
      walletId,
      level,
      eventKind,
      message,
      context: context ?? null,
    });
    insertCount += 1;
    const sweepEvery = Number(process.env['APP_LOGS_SWEEP_EVERY'] ?? 100);
    if (insertCount % sweepEvery === 0) {
      const days = Number(process.env['APP_LOGS_RETENTION_DAYS'] ?? 30);
      const cutoff = new Date(Date.now() - days * 24 * 3600 * 1000);
      await db.delete(appLogs).where(lt(appLogs.createdAt, cutoff));
    }
  } catch {
    // Best-effort: logging must never break a sync.
  }
}
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `npm test --workspace=backend -- tests/activity-log-writer.test.ts`
Expected: PASS (3 tests).

- [ ] **Step 5: Typecheck + commit**

Run: `npm run typecheck --workspace=backend`
Expected: PASS.

```bash
git add backend/src/services/activity-log.ts backend/tests/activity-log-writer.test.ts
git commit -m "feat(logs): clientLog writer with lazy retention sweep"
```

---

### Task 4: Emit events from the sync pipeline

**Files:**
- Modify: `backend/src/services/sync.ts` (inside `syncWallet`, around the existing flow)
- Test: `backend/tests/activity-log-sync.test.ts`

**Interfaces:**
- Consumes: `clientLog`, `LogEvent` (Tasks 2–3); existing `syncWallet(userId, walletId)` body.
- Produces: log rows during a sync — at minimum `sync_started` at entry and `sync_completed` at successful exit, with `provider_rate_limited`(prices) when the price table reports `rateLimited`.

Wire the minimum set first; other events (defi_unavailable, drift_detected) can be added in the same pattern but are not required for the MVP test gate.

- [ ] **Step 1: Write the failing test**

Create `backend/tests/activity-log-sync.test.ts`. Mirror the harness of `tests/sync-streaming.test.ts` (fake Helius client via `__setHeliusClientForTests`, `setupTestDb`). The assertion:

```ts
// (imports + fake client setup copied from sync-streaming.test.ts harness)
import { eq } from 'drizzle-orm';
import { appLogs } from '../src/db/schema.js';

it('records sync_started and sync_completed for a successful sync', async () => {
  // ...seed user+wallet, set a fake Helius client returning a couple of txs...
  await syncWallet(userId, walletId);
  const db = getDb();
  const kinds = (await db.select().from(appLogs).where(eq(appLogs.userId, userId)))
    .map((r) => r.eventKind);
  expect(kinds).toContain('sync_started');
  expect(kinds).toContain('sync_completed');
});
```

(Note: `PRICES_NETWORK_ENABLED` is pinned off in `tests/setup.ts`, so the price path is network-free and deterministic here.)

- [ ] **Step 2: Run the test to verify it fails**

Run: `npm test --workspace=backend -- tests/activity-log-sync.test.ts`
Expected: FAIL — no `sync_started` / `sync_completed` rows yet.

- [ ] **Step 3: Emit events in syncWallet**

In `backend/src/services/sync.ts`, add `import { clientLog } from './activity-log.js';` at the top. At the start of the `syncWallet` body (after the wallet row is loaded at ~line 114, so `wallet.label` is available):

```ts
  await clientLog(userId, walletId, { kind: 'sync_started', wallet: wallet.label });
```

After the price table is built (`prefetchPrices` returns `priceTable` ~line 197), surface a rate-limit if it occurred:

```ts
  if (priceTable.rateLimited) {
    await clientLog(userId, walletId, { kind: 'provider_rate_limited', provider: 'prices', droppedCount: 0 });
  }
```

At the successful end of `syncWallet` (before the final return), emit completion. `syncWallet` already tracks `let inserted = 0;` (incremented by `returned.length` after each `INSERT ... ON CONFLICT` at ~line 262) and returns `{ inserted, total }`. Reuse those exact variables — do NOT introduce new counters:

```ts
  await clientLog(userId, walletId, {
    kind: 'sync_completed',
    transfersFound: total,
    newTransfers: inserted,
  });
```

(`inserted` and `total` are the real variables in `syncWallet`'s `Promise<{ inserted: number; total: number }>` return — confirmed at `backend/src/services/sync.ts:108` and `:143`. If `total` is computed only at the return statement, emit this log right before that return so both are in scope.)

- [ ] **Step 4: Run the test to verify it passes**

Run: `npm test --workspace=backend -- tests/activity-log-sync.test.ts`
Expected: PASS.

- [ ] **Step 5: Run the sync suite to check no regressions**

Run: `npm test --workspace=backend -- tests/sync-streaming.test.ts tests/sync-slot-txtype.test.ts`
Expected: PASS (logging is best-effort and additive).

- [ ] **Step 6: Typecheck + commit**

Run: `npm run typecheck --workspace=backend`
Expected: PASS.

```bash
git add backend/src/services/sync.ts backend/tests/activity-log-sync.test.ts
git commit -m "feat(logs): emit sync_started/completed/rate_limited from sync pipeline"
```

---

### Task 5: `/api/logs` route (read, export, clear)

**Files:**
- Create: `backend/src/routes/logs.ts`
- Modify: `backend/src/app.ts:83` (register route after `label-encryption`, before `admin`)
- Test: `backend/tests/logs-route.test.ts`

**Interfaces:**
- Consumes: `appLogs` table; `authMiddleware`, `apiLimiter` (already imported in `app.ts`).
- Produces:
  - `GET /api/logs?limit&level&since` → `{ data: AppLogPublic[] }`, reverse-chronological, own rows only.
  - `GET /api/logs/export` → `text/plain` attachment of own rows.
  - `DELETE /api/logs` → `{ deleted: number }` for own rows.

- [ ] **Step 1: Write the failing test**

Create `backend/tests/logs-route.test.ts`:

```ts
import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';
import { setupTestDb } from './helpers/test-db.js';
import { getDb } from '../src/db/db.js';
import { users, appLogs } from '../src/db/schema.js';
import { createApp } from '../src/app.js';
import { signToken } from '../src/middleware/auth.js';

let app: ReturnType<typeof createApp>;
let token = '';
let otherToken = '';

beforeAll(async () => {
  process.env['JWT_SECRET'] = 'test-secret';
  await setupTestDb();
  app = createApp();
  const db = getDb();
  const [u] = await db.insert(users).values({ email: 'me@example.com', passwordHash: 'x' }).returning();
  const [other] = await db.insert(users).values({ email: 'them@example.com', passwordHash: 'x' }).returning();
  token = signToken({ userId: u!.id, email: u!.email });
  otherToken = signToken({ userId: other!.id, email: other!.email });
  await db.insert(appLogs).values([
    { userId: u!.id, walletId: null, level: 'info', eventKind: 'sync_started', message: 'mine' },
    { userId: other!.id, walletId: null, level: 'info', eventKind: 'sync_started', message: 'theirs' },
  ]);
});

describe('GET /api/logs', () => {
  it('returns only the caller’s rows', async () => {
    const r = await request(app).get('/api/logs').set('Authorization', `Bearer ${token}`);
    expect(r.status).toBe(200);
    const messages = (r.body.data as { message: string }[]).map((x) => x.message);
    expect(messages).toContain('mine');
    expect(messages).not.toContain('theirs');
  });

  it('export returns text/plain with the caller’s rows only', async () => {
    const r = await request(app).get('/api/logs/export').set('Authorization', `Bearer ${token}`);
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toMatch(/text\/plain/);
    expect(r.text).toContain('mine');
    expect(r.text).not.toContain('theirs');
  });

  it('DELETE clears only the caller’s rows', async () => {
    const r = await request(app).delete('/api/logs').set('Authorization', `Bearer ${otherToken}`);
    expect(r.status).toBe(200);
    expect(r.body.deleted).toBe(1);
    const db = getDb();
    const left = await db.select().from(appLogs);
    expect(left).toHaveLength(1); // only 'mine' survives
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npm test --workspace=backend -- tests/logs-route.test.ts`
Expected: FAIL — 404 (route not registered).

- [ ] **Step 3: Write the route**

Create `backend/src/routes/logs.ts` (follow the `routes/rules.ts` shape):

```ts
import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { and, desc, eq, gte, lt } from 'drizzle-orm';
import { getDb } from '../db/db.js';
import { appLogs, type AppLog } from '../db/schema.js';

const router = Router();

const querySchema = z.object({
  limit: z.coerce.number().int().min(1).max(5000).default(1000),
  level: z.enum(['info', 'warn', 'error']).optional(),
  since: z.coerce.date().optional(),
});

function toPublic(r: AppLog) {
  return {
    id: r.id,
    walletId: r.walletId,
    level: r.level,
    eventKind: r.eventKind,
    message: r.message,
    context: r.context,
    createdAt: r.createdAt,
  };
}

async function fetchRows(userId: string, q: z.infer<typeof querySchema>): Promise<AppLog[]> {
  const db = getDb();
  const clauses = [eq(appLogs.userId, userId)];
  if (q.level) clauses.push(eq(appLogs.level, q.level));
  if (q.since) clauses.push(gte(appLogs.createdAt, q.since));
  return db
    .select()
    .from(appLogs)
    .where(and(...clauses))
    .orderBy(desc(appLogs.createdAt))
    .limit(q.limit);
}

router.get('/', async (req: Request, res: Response) => {
  const q = querySchema.parse(req.query);
  const rows = await fetchRows(req.auth!.userId, q);
  res.json({ data: rows.map(toPublic) });
});

router.get('/export', async (req: Request, res: Response) => {
  const q = querySchema.parse({ ...req.query, limit: 5000 });
  const rows = await fetchRows(req.auth!.userId, q);
  const body = rows
    .map((r) => `${r.createdAt.toISOString()}  [${r.level.toUpperCase()}]  ${r.message}`)
    .join('\n');
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="chainbook-activity-log.txt"');
  res.send(body + '\n');
});

router.delete('/', async (req: Request, res: Response) => {
  const db = getDb();
  const deleted = await db.delete(appLogs).where(eq(appLogs.userId, req.auth!.userId)).returning();
  res.json({ deleted: deleted.length });
});

export default router;
```

- [ ] **Step 4: Register the route in app.ts**

In `backend/src/app.ts`, add the import near the other route imports and register it after line 83 (`label-encryption`), before `admin`:

```ts
import logsRoutes from './routes/logs.js';
// ...
  app.use('/api/logs', authMiddleware, apiLimiter, logsRoutes);
```

- [ ] **Step 5: Run the test to verify it passes**

Run: `npm test --workspace=backend -- tests/logs-route.test.ts`
Expected: PASS (3 tests).

- [ ] **Step 6: Typecheck + commit**

Run: `npm run typecheck --workspace=backend`
Expected: PASS.

```bash
git add backend/src/routes/logs.ts backend/src/app.ts backend/tests/logs-route.test.ts
git commit -m "feat(logs): GET/DELETE /api/logs + text export, per-user scoped"
```

---

### Task 6: `LogsTab.vue` + Settings wiring + FAQ

**Files:**
- Create: `frontend/src/components/config/LogsTab.vue`
- Modify: `frontend/src/views/ConfigurationView.vue` (add `'logs'` to `Tab` type, `VALID_TABS`, `tabs` array, import, `v-if` render)
- Modify: `frontend/src/views/FaqView.vue` (add `#activity-log` entry; de-brand the existing Helius mention at ~line 324)

**Interfaces:**
- Consumes: `GET /api/logs`, `GET /api/logs/export`, `DELETE /api/logs` (Task 5) via `api/client.ts`.
- Produces: a Settings tab; no exports consumed elsewhere.

- [ ] **Step 1: Add the tab to ConfigurationView.vue**

In `frontend/src/views/ConfigurationView.vue`:
- Add import: `import LogsTab from '@/components/config/LogsTab.vue';`
- Extend the `Tab` type: `'profile' | 'wallets' | 'address-book' | 'rules' | 'categories' | 'backup' | 'logs'`
- Add `'logs'` to `VALID_TABS`.
- Add to the `tabs` array: `{ key: 'logs', label: 'Activity Log' }`
- Add the render line alongside the others: `<LogsTab v-if="tab === 'logs'" />`

- [ ] **Step 2: Write LogsTab.vue**

Create `frontend/src/components/config/LogsTab.vue`. A mono table with level filter, text search, Copy all + Download buttons. Fetch on mount via the existing `api` client. Mirror the structure/styling of `RulesTab.vue` (same control heights, theme tokens, no italic).

```vue
<script setup lang="ts">
import { ref, computed, onMounted } from 'vue';
import { api } from '@/api/client';

interface LogRow {
  id: string;
  walletId: string | null;
  level: 'info' | 'warn' | 'error';
  eventKind: string;
  message: string;
  context: Record<string, unknown> | null;
  createdAt: string;
}

const rows = ref<LogRow[]>([]);
const loading = ref(false);
const levelFilter = ref<'' | 'info' | 'warn' | 'error'>('');
const search = ref('');

const filtered = computed(() =>
  rows.value.filter((r) => {
    if (levelFilter.value && r.level !== levelFilter.value) return false;
    if (search.value && !r.message.toLowerCase().includes(search.value.toLowerCase())) return false;
    return true;
  }),
);

async function load() {
  loading.value = true;
  try {
    // api.get<T> returns T directly (see frontend/src/api/client.ts:127); the
    // route wraps rows in { data }, so T is { data: LogRow[] }.
    const res = await api.get<{ data: LogRow[] }>('/api/logs?limit=1000');
    rows.value = res.data;
  } finally {
    loading.value = false;
  }
}

function asText(): string {
  return filtered.value
    .map((r) => `${new Date(r.createdAt).toISOString()}  [${r.level.toUpperCase()}]  ${r.message}`)
    .join('\n');
}

async function copyAll() {
  await navigator.clipboard.writeText(asText());
}

function download() {
  const blob = new Blob([asText() + '\n'], { type: 'text/plain' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'chainbook-activity-log.txt';
  a.click();
  URL.revokeObjectURL(url);
}

onMounted(load);
</script>

<template>
  <div class="logs-tab">
    <p class="hint">
      Recent activity on your wallets — sync, prices, and DeFi position checks.
      Copy or download this when you report a problem so we can see what happened.
    </p>
    <div class="controls">
      <select v-model="levelFilter">
        <option value="">All levels</option>
        <option value="info">Info</option>
        <option value="warn">Warning</option>
        <option value="error">Error</option>
      </select>
      <input v-model="search" placeholder="Search messages…" />
      <button :disabled="!filtered.length" @click="copyAll">Copy all</button>
      <button :disabled="!filtered.length" @click="download">Download .txt</button>
    </div>

    <p v-if="!loading && !rows.length" class="empty">
      No activity logged yet — run a sync to see events here.
    </p>

    <table v-else class="mono">
      <thead>
        <tr><th>Time</th><th>Level</th><th>Message</th></tr>
      </thead>
      <tbody>
        <tr v-for="r in filtered" :key="r.id">
          <td>{{ new Date(r.createdAt).toLocaleString() }}</td>
          <td><span class="badge" :class="r.level">{{ r.level }}</span></td>
          <td>{{ r.message }}</td>
        </tr>
      </tbody>
    </table>
  </div>
</template>

<style scoped>
/* Theme tokens are prefixed --color-* (see frontend/src/styles/main.css). */
.logs-tab { display: flex; flex-direction: column; gap: 12px; }
.hint { color: var(--color-fg-muted); font-size: 13px; }
.controls { display: flex; gap: 8px; align-items: center; }
.controls input { flex: 1; height: var(--control-h); }
.empty { color: var(--color-fg-muted); padding: 24px 0; }
table.mono { width: 100%; border-collapse: collapse; font-size: 13px; }
table.mono th, table.mono td { text-align: left; padding: 6px 8px; border-bottom: 1px solid var(--color-border); vertical-align: top; }
.badge { font-size: 11px; padding: 1px 6px; border-radius: 4px; }
.badge.info { background: var(--color-surface); color: var(--color-fg-muted); }
.badge.warn { background: var(--color-warning); color: var(--color-on-accent); }
.badge.error { background: var(--color-danger); color: var(--color-on-accent); }
</style>
```

(Signatures already verified: `api.get<T>(path)` returns `T` directly (`frontend/src/api/client.ts:127`), `api.delete<T>(path)` exists too. Theme tokens are `--color-*` (`frontend/src/styles/main.css`), used above. `RulesTab.vue` is the styling reference.)

- [ ] **Step 3: Add the FAQ entry + de-brand existing mention**

In `frontend/src/views/FaqView.vue`:
- Add a new entry anchored `#activity-log`: explain the tab shows recent activity on the user's wallets (sync, prices, DeFi checks), how to attach it to a ticket (Copy/Download), and that messages name a "transaction history provider" or "price data provider" rather than internal vendor names.
- At ~line 324, change the text that currently names "Helius rate-limit" to the neutral "the transaction history provider was rate-limited" (no brand).

- [ ] **Step 4: Typecheck the frontend**

Run: `npm run typecheck --workspace=frontend`
Expected: PASS.

- [ ] **Step 5: Manual smoke (optional but recommended)**

Run `npm run dev`, open `http://localhost:5173/configuration?tab=logs`, run a wallet sync, confirm rows appear and Copy/Download work.

- [ ] **Step 6: Commit**

```bash
git add frontend/src/components/config/LogsTab.vue frontend/src/views/ConfigurationView.vue frontend/src/views/FaqView.vue
git commit -m "feat(logs): Activity Log tab in Settings + FAQ entry, de-brand Helius mention"
```

---

## Done criteria

- A wallet sync writes `sync_started` + `sync_completed` (and `provider_rate_limited` when prices throttle) to `app_logs`.
- `GET /api/logs` returns only the caller's rows; export and delete are per-user.
- Settings → Activity Log renders the rows with level filter, search, Copy, Download.
- No client-facing message contains a vendor brand; FAQ explains the tab and the de-branded mention is fixed.
- `npm run typecheck` (both workspaces) + `npm test --workspace=backend` green.

## Post-MVP (explicitly deferred — do not build now)

- AsyncLocalStorage / blind console capture; live tail/SSE; operator-wide view; write rate-limiting; auth/import-export event logging; expandable `context` UI (column exists, render later).
