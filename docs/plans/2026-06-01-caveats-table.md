# Caveats detail table + price resolution — Implementation Plan

**Goal:** Turn the tax-export caveats into a detail table (transaction · date · asset) with a per-row "Pull price" action that backfills the missing historical USD price into the ledger.

**Architecture:** Enrich the `Caveat` IR with `date`/`mint`/`symbol`/`resolvable` and emit `no_price` per `(signature, mint)`; add `resolveTransferPrices` to `price-backfill.ts` (reusing `prefetchPrices`) behind a new `POST /api/reports/resolve-price`; render caveats as a table in `ReportsView` with a Pull button gated on `resolvable`.

**Tech Stack:** TypeScript (ESM, strict, `noUncheckedIndexedAccess`), Express, Drizzle, Zod, Vitest + supertest + pg-mem, Vue 3 `<script setup>`.

Design reference: `docs/specs/2026-06-01-caveats-table-design.md`.

---

## File Structure

**Backend (modify):**
- `backend/src/services/tax-export/events.ts` — extend `Caveat` interface.
- `backend/src/services/tax-export/extract.ts` — per-`(signature,mint)` `no_price`, thread `symbol`, enrich caveats.
- `backend/src/services/price-backfill.ts` — add `resolveTransferPrices`.
- `backend/src/routes/reports.ts` — add `POST /resolve-price`.

**Backend (tests):**
- `backend/tests/tax-export-extract.test.ts` — extend.
- `backend/tests/tax-export-resolve.test.ts` — new.
- `backend/tests/reports-route.test.ts` — extend.

**Frontend (modify):**
- `frontend/src/views/ReportsView.vue` — caveats table + Pull action.

**Docs (modify):**
- `docs/business-logic.md`, `TASK_DONE.md`.

Test commands (from repo root):
- `npm test --workspace=backend -- tests/<file>.test.ts`
- `npm run typecheck`

---

## Task 1: Enrich caveats + per-asset `no_price` in extraction

**Files:**
- Modify: `backend/src/services/tax-export/events.ts`
- Modify: `backend/src/services/tax-export/extract.ts`
- Test: `backend/tests/tax-export-extract.test.ts`

- [ ] **Step 1: Write the failing tests**

Append these three tests inside the existing `describe('buildTaxEvents', ...)` block in `backend/tests/tax-export-extract.test.ts` (the `WIF` constant and `row()` factory already exist in that file):

```ts
  it('emits a resolvable no_price caveat (asset + date) for an unpriced token with a symbol', () => {
    const { caveats } = buildTaxEvents([
      row({ signature: 'np1', direction: 'in', mint: WIF, symbol: 'WIF', amount: '500', priceUsd: null }),
    ]);
    const np = caveats.find((c) => c.kind === 'no_price')!;
    expect(np.resolvable).toBe(true);
    expect(np.mint).toBe(WIF);
    expect(np.symbol).toBe('WIF');
    expect(np.txHash).toBe('np1');
    expect(typeof np.date).toBe('string');
  });

  it('marks an unpriced token without a symbol as not resolvable', () => {
    const { caveats } = buildTaxEvents([
      row({ signature: 'np2', direction: 'in', mint: WIF, symbol: null, amount: '500', priceUsd: null }),
    ]);
    const np = caveats.find((c) => c.kind === 'no_price')!;
    expect(np.resolvable).toBe(false);
  });

  it('emits one no_price caveat per unpriced asset in a multi-asset transaction', () => {
    const M2 = 'Mint2222222222222222222222222222222222222222';
    const { caveats } = buildTaxEvents([
      row({ signature: 'np3', direction: 'in', mint: WIF, symbol: 'WIF', amount: '500', priceUsd: null }),
      row({ signature: 'np3', direction: 'out', mint: M2, symbol: 'FOO', amount: '10', priceUsd: null }),
    ]);
    expect(caveats.filter((c) => c.kind === 'no_price')).toHaveLength(2);
  });
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npm test --workspace=backend -- tests/tax-export-extract.test.ts`
Expected: the three new tests FAIL (`np.resolvable`/`np.mint` undefined; multi-asset emits only 1 no_price).

- [ ] **Step 3: Extend the `Caveat` interface**

In `backend/src/services/tax-export/events.ts`, replace the existing `Caveat` interface:

```ts
export interface Caveat {
  kind: CaveatKind;
  message: string;
  txHash?: string;
}
```
with:
```ts
export interface Caveat {
  kind: CaveatKind;
  message: string;
  txHash?: string;
  date?: string;          // ISO timestamp of the transaction (event ts)
  mint?: string;          // the asset the caveat concerns
  symbol?: string | null; // for display
  resolvable?: boolean;   // a "Pull price" action is offered for this row
}
```

- [ ] **Step 4: Thread `symbol` through the net map and `NetLeg` in `extract.ts`**

In `backend/src/services/tax-export/extract.ts`:

(a) Replace the `NetLeg` interface (currently around line 68):
```ts
interface NetLeg { mint: string; currency: string; amount: number; usd: number | null; decimals: number }
```
with:
```ts
interface NetLeg { mint: string; currency: string; amount: number; usd: number | null; decimals: number; symbol: string | null }
```

(b) Replace the `net` map declaration + population loop (the block starting `const net = new Map<...>` through the `symbolMints.set(currency, seen);` line) with:
```ts
    // Net per normalized mint across both directions.
    const net = new Map<string, { mint: string; currency: string; in: number; out: number; priceUsd: string | null; decimals: number; symbol: string | null }>();
    for (const r of econRows) {
      const mint = normalizeMint(r.mint);
      const currency = currencyFor(r.mint, r.symbol);
      const entry = net.get(mint) ?? { mint, currency, in: 0, out: 0, priceUsd: r.priceUsd, decimals: r.decimals, symbol: r.symbol };
      if (r.direction === 'in') entry.in += Number(r.amount);
      else entry.out += Number(r.amount);
      if (!entry.priceUsd && r.priceUsd) entry.priceUsd = r.priceUsd; // also treats '' as missing
      if (!entry.symbol && r.symbol) entry.symbol = r.symbol;
      entry.decimals = Math.max(entry.decimals, r.decimals);
      net.set(mint, entry);
      const seen = symbolMints.get(currency) ?? new Set<string>();
      seen.add(mint);
      symbolMints.set(currency, seen);
    }
```

(c) Replace the two `netIn.push`/`netOut.push` lines:
```ts
      if (residual > 0) netIn.push({ mint: e.mint, currency: e.currency, amount: residual, usd: legUsd(e.mint, residual, e.priceUsd), decimals: e.decimals });
      else netOut.push({ mint: e.mint, currency: e.currency, amount: -residual, usd: legUsd(e.mint, -residual, e.priceUsd), decimals: e.decimals });
```
with:
```ts
      if (residual > 0) netIn.push({ mint: e.mint, currency: e.currency, amount: residual, usd: legUsd(e.mint, residual, e.priceUsd), decimals: e.decimals, symbol: e.symbol });
      else netOut.push({ mint: e.mint, currency: e.currency, amount: -residual, usd: legUsd(e.mint, -residual, e.priceUsd), decimals: e.decimals, symbol: e.symbol });
```

- [ ] **Step 5: Add `date` to the three `multi_asset_split` caveats**

Still in `extract.ts`, add `, date: ts.toISOString()` before `txHash: signature` in each of the three `multi_asset_split` pushes. They become:
```ts
        caveats.push({ kind: 'multi_asset_split', message: `Transaction touched ${netOut.length + netIn.length} assets; split into extra row(s).`, date: ts.toISOString(), txHash: signature });
```
```ts
        caveats.push({ kind: 'multi_asset_split', message: `Transaction received ${netIn.length} assets; split into separate rows.`, date: ts.toISOString(), txHash: signature });
```
```ts
        caveats.push({ kind: 'multi_asset_split', message: `Transaction sent ${netOut.length} assets; split into separate rows.`, date: ts.toISOString(), txHash: signature });
```

- [ ] **Step 6: Replace the aggregate `no_price` block with one caveat per unpriced asset**

Replace this block:
```ts
    if ([...netOut, ...netIn].some((l) => l.usd === null)) {
      caveats.push({ kind: 'no_price', message: `No USD price for one or more assets in ${signature.slice(0, 8)}…; Net Worth left blank.`, txHash: signature });
    }
```
with:
```ts
    // One no_price caveat per unpriced asset so the UI can show the exact
    // transaction + asset and offer a per-row "Pull price" action. An asset is
    // "resolvable" when it has a symbol (a recognised token, not a bare mint);
    // spam rows are already dropped by the `kept` filter above.
    for (const leg of [...netOut, ...netIn]) {
      if (leg.usd !== null) continue;
      const display = leg.symbol ?? `${leg.mint.slice(0, 4)}..${leg.mint.slice(-4)}`;
      caveats.push({
        kind: 'no_price',
        message: `No USD price for ${display}; Net Worth left blank.`,
        txHash: signature,
        date: ts.toISOString(),
        mint: leg.mint,
        symbol: leg.symbol,
        resolvable: !!(leg.symbol && leg.symbol.trim()),
      });
    }
```

- [ ] **Step 7: Add `symbol` to the `ambiguous_symbol` caveat**

Replace:
```ts
      caveats.push({ kind: 'ambiguous_symbol', message: `Symbol "${symbol}" maps to ${mints.size} different mints; Koinly may mis-price it.` });
```
with:
```ts
      caveats.push({ kind: 'ambiguous_symbol', message: `Symbol "${symbol}" maps to ${mints.size} different mints; Koinly may mis-price it.`, symbol });
```

- [ ] **Step 8: Run tests + typecheck**

Run: `npm test --workspace=backend -- tests/tax-export-extract.test.ts`
Expected: PASS (all, including the 3 new + the pre-existing no_price/multi-asset/ambiguous tests).
Run: `npm run typecheck`
Expected: clean.

- [ ] **Step 9: Commit**

```bash
git add backend/src/services/tax-export/events.ts backend/src/services/tax-export/extract.ts backend/tests/tax-export-extract.test.ts
git commit -m "feat(tax-export): per-asset no_price caveats with date/mint/symbol/resolvable"
```

---

## Task 2: `resolveTransferPrices` service

**Files:**
- Modify: `backend/src/services/price-backfill.ts`
- Test: `backend/tests/tax-export-resolve.test.ts`

- [ ] **Step 1: Write the failing test**

Create `backend/tests/tax-export-resolve.test.ts`:

```ts
import { describe, it, expect, beforeEach } from 'vitest';
import { eq } from 'drizzle-orm';
import { setupTestDb } from './helpers/test-db.js';
import { getDb } from '../src/db/db.js';
import { users, wallets, transfers } from '../src/db/schema.js';
import { resolveTransferPrices } from '../src/services/price-backfill.js';

const WIF = 'EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm';

// Mimics the DefiLlama historical response; price=null → unknown token.
function makeFetch(price: number | null) {
  return (async () => {
    const coins = price === null ? {} : { [`solana:${WIF}`]: { price, confidence: 0.99 } };
    return new Response(JSON.stringify({ coins }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
}

let userId = '';
let otherUserId = '';
let walletId = '';

beforeEach(async () => {
  await setupTestDb();
  const db = getDb();
  const [u] = await db.insert(users).values({ email: 'r@example.com', passwordHash: 'x' }).returning();
  const [o] = await db.insert(users).values({ email: 'o@example.com', passwordHash: 'x' }).returning();
  userId = u!.id;
  otherUserId = o!.id;
  const [w] = await db.insert(wallets).values({ userId, address: 'A', label: 'A', color: 'slate' }).returning();
  walletId = w!.id;
});

async function seed(): Promise<void> {
  await getDb().insert(transfers).values({
    userId, walletId, signature: 'sigR', blockTime: new Date('2025-06-01T10:00:00Z'),
    direction: 'in', fromAddress: 'X', toAddress: 'Y', mint: WIF, symbol: 'WIF',
    amount: '500', amountRaw: '500', decimals: 6, type: 'TRANSFER', priceUsd: null,
    blockchain: 'solana', source: 'manual',
  });
}

describe('resolveTransferPrices', () => {
  it('writes the fetched price to matching unpriced rows and returns it', async () => {
    await seed();
    const res = await resolveTransferPrices(userId, { signature: 'sigR', mint: WIF }, { fetchImpl: makeFetch(0.0123), now: () => 0, priceStore: null });
    expect(res.resolved).toBe(1);
    expect(res.priceUsd).toBe('0.0123');
    const [r] = await getDb().select().from(transfers).where(eq(transfers.signature, 'sigR'));
    expect(r!.priceUsd).toBe('0.0123');
  });

  it('returns resolved 0 and writes nothing when no price is available', async () => {
    await seed();
    const res = await resolveTransferPrices(userId, { signature: 'sigR', mint: WIF }, { fetchImpl: makeFetch(null), now: () => 0, priceStore: null });
    expect(res.resolved).toBe(0);
    const [r] = await getDb().select().from(transfers).where(eq(transfers.signature, 'sigR'));
    expect(r!.priceUsd).toBeNull();
  });

  it("does not touch another user's rows", async () => {
    await seed();
    const res = await resolveTransferPrices(otherUserId, { signature: 'sigR', mint: WIF }, { fetchImpl: makeFetch(0.0123), now: () => 0, priceStore: null });
    expect(res.resolved).toBe(0);
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npm test --workspace=backend -- tests/tax-export-resolve.test.ts`
Expected: FAIL — `resolveTransferPrices` is not exported.

- [ ] **Step 3: Implement `resolveTransferPrices`**

In `backend/src/services/price-backfill.ts`:

First confirm the imports at the top of the file include `isNull` and `eq` from `drizzle-orm` and `prefetchPrices`, `USD_STABLE_MINTS` from `../adapters/prices.js` (they are already used by `backfillPricesForWallet`). Add `type PrefetchPricesOptions` to the prices import, e.g.:
```ts
import { prefetchPrices, USD_STABLE_MINTS, type PrefetchPricesOptions } from '../adapters/prices.js';
```

Append this function to the end of the file:
```ts
export interface ResolvePriceResult {
  resolved: number;
  priceUsd?: string;
}

// Backfill the historical USD price for the unpriced transfers of one
// (signature, mint) — the per-row "Pull price" action behind
// POST /api/reports/resolve-price. Writes transfers.price_usd so the price
// shows up everywhere (export, dashboard, snapshot), not just the export.
// `priceOpts` is a test seam forwarded to prefetchPrices.
export async function resolveTransferPrices(
  userId: string,
  args: { signature: string; mint: string },
  priceOpts: PrefetchPricesOptions = {},
): Promise<ResolvePriceResult> {
  const db = getDb();
  const rows = await db
    .select({ id: transfers.id, mint: transfers.mint, blockTime: transfers.blockTime })
    .from(transfers)
    .where(and(
      eq(transfers.userId, userId),
      eq(transfers.signature, args.signature),
      eq(transfers.mint, args.mint),
      isNull(transfers.priceUsd),
    ));
  if (rows.length === 0) return { resolved: 0 };

  // Defensive: a stablecoin should never reach here (it's never no_price),
  // but keep the service correct standalone.
  if (USD_STABLE_MINTS.has(args.mint)) {
    await db.update(transfers).set({ priceUsd: '1' }).where(inArray(transfers.id, rows.map((r) => r.id)));
    return { resolved: rows.length, priceUsd: '1' };
  }

  const tsOf = (bt: Date): number => Math.floor((bt instanceof Date ? bt : new Date(bt as unknown as string)).getTime() / 1000);
  const pairs = rows.map((r) => ({ mint: r.mint, timestamp: tsOf(r.blockTime) }));
  const table = await prefetchPrices(pairs, { bucketSeconds: 300, ...priceOpts });

  let resolved = 0;
  let priceUsd: string | undefined;
  for (const r of rows) {
    const price = table.get(r.mint, tsOf(r.blockTime));
    if (price !== null && price !== undefined) {
      const p = String(price);
      await db.update(transfers).set({ priceUsd: p }).where(eq(transfers.id, r.id));
      resolved += 1;
      priceUsd ??= p;
    }
  }
  return { resolved, priceUsd };
}
```

Verify `and`, `inArray`, `isNull`, `eq` are all imported in the file (add any missing to the existing `drizzle-orm` import). `transfers` and `getDb` are already imported.

- [ ] **Step 4: Run test + typecheck**

Run: `npm test --workspace=backend -- tests/tax-export-resolve.test.ts`
Expected: PASS (3 tests).

If `table.get(WIF, ts)` returns null in the "writes the fetched price" test, the cause is almost certainly DefiLlama mint-key mapping: confirm `prefetchPrices` keys non-SOL mints as `solana:<mint>` (read `priceMint` / the response parsing in `backend/src/adapters/prices.ts`) and align the mock's coin key. Do NOT change `prefetchPrices`; fix the test's coin key to match.

Run: `npm run typecheck`
Expected: clean.

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/price-backfill.ts backend/tests/tax-export-resolve.test.ts
git commit -m "feat(tax-export): resolveTransferPrices — per-(signature,mint) price backfill"
```

---

## Task 3: `POST /api/reports/resolve-price` route

**Files:**
- Modify: `backend/src/routes/reports.ts`
- Test: `backend/tests/reports-route.test.ts`

- [ ] **Step 1: Write the failing tests**

In `backend/tests/reports-route.test.ts`:

(a) At the top of the file, add the `vi` import and a `WIF` constant + a permissive fetch mock. The existing import line is `import { describe, it, expect, beforeAll } from 'vitest';` — change it to include `vi` and `afterEach`:
```ts
import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
```
Add near the other constants (after the `USDC` const):
```ts
const WIF = 'EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm';
function makeFetch(price: number | null) {
  return (async () => {
    const coins = price === null ? {} : { [`solana:${WIF}`]: { price, confidence: 0.99 } };
    return new Response(JSON.stringify({ coins }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
}
```

(b) The existing `beforeAll` creates the test user as a local `const [u]`. Add a module-scoped `let userId = '';` next to the other `let` declarations, and inside `beforeAll` after the user is created add `userId = u!.id;` (so the resolve test can seed a transfer for that user). Also add an `afterEach(() => { vi.unstubAllGlobals(); });` after the `beforeAll`.

(c) Add these tests inside the `describe('GET /api/reports/export', ...)` block (they exercise the sibling POST route; keeping them in the same file reuses the app + auth setup):
```ts
  it('resolve-price rejects an invalid signature or mint', async () => {
    const res = await request(app)
      .post('/api/reports/resolve-price')
      .set('Authorization', `Bearer ${token}`)
      .send({ signature: 'short', mint: 'x' });
    expect(res.status).toBe(400);
  });

  it('resolve-price backfills the price for a matching transfer', async () => {
    const sig = 'R'.repeat(80);
    await getDb().insert(transfers).values({
      userId, walletId, signature: sig,
      blockTime: new Date('2025-07-01T10:00:00Z'), direction: 'in',
      fromAddress: 'X', toAddress: 'Y', mint: WIF, symbol: 'WIF',
      amount: '500', amountRaw: '500', decimals: 6, type: 'TRANSFER',
      priceUsd: null, blockchain: 'solana', source: 'manual',
    });
    vi.stubGlobal('fetch', makeFetch(0.0123));
    const res = await request(app)
      .post('/api/reports/resolve-price')
      .set('Authorization', `Bearer ${token}`)
      .send({ signature: sig, mint: WIF });
    expect(res.status).toBe(200);
    expect(res.body.resolved).toBe(1);
    expect(res.body.priceUsd).toBe('0.0123');
  });
```

Note: the existing `beforeAll` already declares `walletId`; reuse it. The new transfer is owned by `userId` (the test user), so `token` authorizes it.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm test --workspace=backend -- tests/reports-route.test.ts`
Expected: the two new tests FAIL with 404 (route not added).

- [ ] **Step 3: Add the route**

In `backend/src/routes/reports.ts`:

Add to the imports (next to the other service imports):
```ts
import { resolveTransferPrices } from '../services/price-backfill.js';
```

Add this handler **before** `export default router;`:
```ts
const resolveSchema = z.object({
  signature: z.string().min(64).max(96),
  mint: z.string().min(32).max(44),
});

router.post('/resolve-price', async (req: Request, res: Response) => {
  const userId = req.auth!.userId;
  const parsed = resolveSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Validation failed', details: parsed.error.errors });
    return;
  }
  try {
    const result = await resolveTransferPrices(userId, parsed.data);
    res.json(result);
  } catch (err) {
    console.error('Resolve price error:', err);
    res.status(500).json({ error: 'Failed to resolve price' });
  }
});
```

(`express.json()` is already applied globally in `app.ts`, so `req.body` is parsed.)

- [ ] **Step 4: Run tests + typecheck + full suite**

Run: `npm test --workspace=backend -- tests/reports-route.test.ts`
Expected: PASS (existing 11 + 2 new).
Run: `npm run typecheck`
Expected: clean.
Run: `npm test --workspace=backend`
Expected: no regressions.

- [ ] **Step 5: Commit**

```bash
git add backend/src/routes/reports.ts backend/tests/reports-route.test.ts
git commit -m "feat(tax-export): POST /api/reports/resolve-price"
```

---

## Task 4: Caveats detail table + Pull action (frontend)

**Files:**
- Modify: `frontend/src/views/ReportsView.vue`

- [ ] **Step 1: Read the current file**

Read `frontend/src/views/ReportsView.vue`. Locate (a) the `interface Caveat { ... }` line in `<script setup>`, (b) the `<div v-if="caveats.length > 0" class="caveats">` block in the template, and (c) the `.caveats-list` / `.caveats-toggle` styles.

- [ ] **Step 2: Extend the `Caveat` interface and add resolve logic**

Replace the existing interface line:
```ts
interface Caveat { kind: string; message: string; txHash?: string }
```
with:
```ts
interface Caveat { kind: string; message: string; txHash?: string; date?: string; mint?: string; symbol?: string | null; resolvable?: boolean }

interface ResolveState { loading: boolean; result?: string; error?: string }
```

Then add the following just after the existing `const caveats = ref<Caveat[]>([]);` (or anywhere among the refs in `<script setup>`):
```ts
const resolveStates = ref<Record<string, ResolveState>>({});
function rowKey(c: Caveat): string { return `${c.txHash ?? ''}|${c.mint ?? ''}`; }

const KIND_LABEL: Record<string, string> = {
  no_price: 'No price',
  multi_asset_split: 'Multi-asset split',
  ambiguous_symbol: 'Ambiguous symbol',
  skipped_hidden: 'Hidden rows',
};

function caveatDate(c: Caveat): string {
  return c.date ? c.date.slice(0, 10) : '—';
}
function caveatAsset(c: Caveat): string {
  if (c.symbol) return c.symbol;
  if (c.mint) return `${c.mint.slice(0, 4)}…${c.mint.slice(-4)}`;
  return '—';
}
function txLink(sig?: string): string | null {
  if (!sig) return null;
  return /^[1-9A-HJ-NP-Za-km-z]{43,96}$/.test(sig) ? `https://solscan.io/tx/${sig}` : null;
}

async function pullPrice(c: Caveat): Promise<void> {
  if (!c.txHash || !c.mint) return;
  const key = rowKey(c);
  resolveStates.value = { ...resolveStates.value, [key]: { loading: true } };
  try {
    const res = await api.post<{ resolved: number; priceUsd?: string }>(
      '/api/reports/resolve-price',
      { signature: c.txHash, mint: c.mint },
    );
    if (res.resolved > 0) {
      resolveStates.value = { ...resolveStates.value, [key]: { loading: false, result: `✓ $${res.priceUsd}` } };
      await refreshCaveats();
    } else {
      resolveStates.value = { ...resolveStates.value, [key]: { loading: false, error: 'no price available' } };
    }
  } catch (err) {
    resolveStates.value = { ...resolveStates.value, [key]: { loading: false, error: err instanceof Error ? err.message : 'failed' } };
  }
}
```
(`api` is already imported from `@/api/client`.)

- [ ] **Step 3: Replace the caveats template block with a table**

Replace the entire `<div v-if="caveats.length > 0" class="caveats"> ... </div>` block with:
```vue
      <div v-if="caveats.length > 0" class="caveats">
        <button class="caveats-toggle" type="button" @click="caveatsOpen = !caveatsOpen">
          ⚠ {{ caveats.length }} caveat{{ caveats.length === 1 ? '' : 's' }} — {{ caveatsOpen ? 'hide' : 'show' }}
        </button>
        <table v-if="caveatsOpen" class="caveats-table">
          <thead>
            <tr><th>Type</th><th>Date</th><th>Asset</th><th>Transaction</th><th>Detail</th><th></th></tr>
          </thead>
          <tbody>
            <tr v-for="(c, i) in caveats" :key="i">
              <td><div>{{ KIND_LABEL[c.kind] ?? c.kind }}</div></td>
              <td><div>{{ caveatDate(c) }}</div></td>
              <td><div :title="c.mint ?? ''">{{ caveatAsset(c) }}</div></td>
              <td><div>
                <a v-if="txLink(c.txHash)" :href="txLink(c.txHash) ?? undefined" target="_blank" rel="noopener">
                  {{ c.txHash?.slice(0, 4) }}…{{ c.txHash?.slice(-4) }}
                </a>
                <span v-else>—</span>
              </div></td>
              <td><div>{{ c.message }}</div></td>
              <td><div>
                <template v-if="c.kind === 'no_price' && c.resolvable">
                  <span v-if="resolveStates[rowKey(c)]?.result" class="ok">{{ resolveStates[rowKey(c)]?.result }}</span>
                  <span v-else-if="resolveStates[rowKey(c)]?.error" class="muted">{{ resolveStates[rowKey(c)]?.error }}</span>
                  <button v-else type="button" class="pull" :disabled="resolveStates[rowKey(c)]?.loading" @click="pullPrice(c)">
                    {{ resolveStates[rowKey(c)]?.loading ? '…' : '↓ Pull price' }}
                  </button>
                </template>
                <span v-else>—</span>
              </div></td>
            </tr>
          </tbody>
        </table>
      </div>
```
(Note: cell content is wrapped in `<div>` — never put `display:flex/grid` on a `<td>`, it breaks `colspan`/table layout.)

- [ ] **Step 4: Replace the `.caveats-list` style with table styles**

Replace the `.caveats-list { ... }` rule in the `<style scoped>` block with:
```css
.caveats-table { width: 100%; border-collapse: collapse; font-size: 12px; }
.caveats-table th {
  text-align: left; font-weight: 500; color: var(--color-fg-muted);
  padding: 4px 8px; border-bottom: 1px solid var(--color-border);
}
.caveats-table td { padding: 4px 8px; border-bottom: 1px solid var(--color-border); vertical-align: top; }
.caveats-table a { color: var(--color-fg); text-decoration: underline; }
.pull {
  height: 24px; padding: 0 8px; cursor: pointer; font-size: 11px;
  border: 1px solid var(--color-border-strong); border-radius: 6px; background: var(--color-bg);
}
.pull:disabled { opacity: 0.6; cursor: default; }
.caveats-table .ok { color: var(--color-success, #2e7d32); }
.caveats-table .muted { color: var(--color-fg-muted); }
```

- [ ] **Step 5: Typecheck + smoke**

Run: `npm run typecheck`
Expected: clean.

Optional manual smoke: `npm run dev`, log in, open `/reports`, pick a period that includes an unpriced token with a symbol, expand caveats, click "↓ Pull price" — the row should fill the price and clear on the re-probe.

- [ ] **Step 6: Commit**

```bash
git add frontend/src/views/ReportsView.vue
git commit -m "feat(reports): caveats detail table with per-row Pull price action"
```

---

## Task 5: Docs

**Files:**
- Modify: `docs/business-logic.md`
- Modify: `TASK_DONE.md`

- [ ] **Step 1: Update the Tax export section in `docs/business-logic.md`**

In the "## Tax export (Koinly Universal CSV)" section, replace the existing `**Caveats**` bullet:
```markdown
- **Caveats** (unpriced legs, multi-asset split, скрытые строки, неоднозначные символы) отдаются вне тела CSV — счётчиком в заголовке `X-Chainbook-Caveats` и JSON-пробой `?caveats=1`, никогда comment-строками (парсер Koinly строгий).
```
with:
```markdown
- **Caveats** (unpriced legs, multi-asset split, скрытые строки, неоднозначные символы) отдаются вне тела CSV — счётчиком в заголовке `X-Chainbook-Caveats` и JSON-пробой `?caveats=1`, никогда comment-строками (парсер Koinly строгий). Каждый `no_price` несёт `txHash`/`date`/`mint`/`symbol` и флаг `resolvable` (есть symbol → распознанный токен). UI рендерит caveats таблицей (Type · Date · Asset · Transaction · Detail · Action).
- **Pull price:** для `no_price`-строк с `resolvable=true` кнопка дёргает `POST /api/reports/resolve-price { signature, mint }` → `resolveTransferPrices` тянет DefiLlama historical через `prefetchPrices` и пишет `transfers.price_usd`. Цена появляется во всём леджере (export, dashboard, snapshot), не только в экспорте. Нет цены → `{ resolved: 0 }`, БД не меняется.
```

- [ ] **Step 2: Prepend a `TASK_DONE.md` entry**

Add at the very top of `TASK_DONE.md` (above the latest entry, after the header preamble):
```markdown
## 2026-06-01 — reports: caveats detail table + per-row price resolution

Tax-export caveats are now a detail table (Type · Date · Asset · Transaction · Action) instead of a flat list. `no_price` caveats are emitted per `(signature, mint)` and carry `date`/`mint`/`symbol`/`resolvable`. For recognised tokens (symbol present, non-spam) a per-row **Pull price** button calls `POST /api/reports/resolve-price`, which runs `resolveTransferPrices` (reuses `prefetchPrices` → DefiLlama historical) and writes `transfers.price_usd` — so the price shows up everywhere, not just the export. See `docs/{specs,plans}/2026-06-01-caveats-table*`.

---
```

- [ ] **Step 3: Commit**

```bash
git add docs/business-logic.md TASK_DONE.md
git commit -m "docs(tax-export): caveats table + price-resolution notes"
```

---

## Self-Review

**Spec coverage:**
- Caveat model enrichment (`date`/`mint`/`symbol`/`resolvable`) → Task 1 (events.ts). ✓
- `no_price` per `(signature, mint)`, `resolvable = has symbol` → Task 1 (extract.ts). ✓
- `resolveTransferPrices` reusing `prefetchPrices`, stable-pin, writes `price_usd` → Task 2. ✓
- `POST /api/reports/resolve-price` with zod validation, `{resolved, priceUsd?}`, userId isolation → Task 3. ✓
- Caveats table UI with Pull gated on `no_price && resolvable`, re-probe on success → Task 4. ✓
- Tests: extract granularity/resolvable, resolve service (found / not-found / cross-user), route (400 / 200) → Tasks 1–3. ✓
- Docs → Task 5. ✓

**Deviation from spec (intentional):** the spec listed the cross-user isolation assertion under the route test; it's implemented in the `resolveTransferPrices` unit test (Task 2) where DB access makes it precise, and the route test covers validation + success wiring. Same coverage, better-placed.

**Placeholder scan:** no TBD/TODO; every code step shows full code. ✓

**Type consistency:** `Caveat` (with new optional fields), `NetLeg.symbol`, `ResolvePriceResult`, `resolveTransferPrices(userId, {signature, mint}, priceOpts)`, `PrefetchPricesOptions`, `resolveStates`/`ResolveState`/`rowKey` are referenced consistently across tasks. The route's `resolveTransferPrices(userId, parsed.data)` matches the service signature (priceOpts defaulted). ✓
