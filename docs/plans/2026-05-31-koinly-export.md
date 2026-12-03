# Tax-export engine (Koinly CSV) Implementation Plan

**Goal:** Add a pluggable backend report-engine that exports a user's ledger as Koinly Universal CSV, downloadable from the Reports page.

**Architecture:** A format-neutral core (`extract` → `TaxEvent[]` IR via per-signature netting + multi-mint split) feeds a formatter registry; `koinly` is format #1. A thin route streams the CSV. Pure transform functions are unit-tested with fixtures; the route is covered by a pg-mem integration test.

**Tech Stack:** TypeScript (ESM, `noUncheckedIndexedAccess`), Express, Drizzle ORM, Zod, Vitest + supertest + pg-mem, Vue 3 (`<script setup>`), Pinia composables.

Design reference: `docs/specs/2026-05-31-koinly-export-design.md`.

---

## File Structure

**Backend (create):**
- `backend/src/services/tax-export/events.ts` — IR types, type→tag classifier, type sets.
- `backend/src/services/tax-export/extract.ts` — `buildTaxEvents` (pure) + `extract` (DB).
- `backend/src/services/tax-export/csv.ts` — generic RFC-4180 serializer.
- `backend/src/services/tax-export/formats/koinly.ts` — Koinly formatter + `Formatter` interface.
- `backend/src/services/tax-export/formats/registry.ts` — formatter registry.
- `backend/src/routes/reports.ts` — `GET /api/reports/export`.

**Backend (modify):**
- `backend/src/app.ts` — import + mount `reportsRoutes`.

**Backend (tests, create):**
- `backend/tests/tax-export-csv.test.ts`
- `backend/tests/tax-export-events.test.ts`
- `backend/tests/tax-export-extract.test.ts`
- `backend/tests/tax-export-koinly.test.ts`
- `backend/tests/reports-route.test.ts`

**Frontend (modify):**
- `frontend/src/views/ReportsView.vue` — replace placeholder with the export form.

Test commands (run from repo root):
- Single file: `npm test --workspace=backend -- tests/tax-export-csv.test.ts`
- By name: `npm test --workspace=backend -- -t "escapes commas"`
- Typecheck: `npm run typecheck`

---

## Task 1: Generic CSV serializer (`csv.ts`)

**Files:**
- Create: `backend/src/services/tax-export/csv.ts`
- Test: `backend/tests/tax-export-csv.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
// backend/tests/tax-export-csv.test.ts
import { describe, it, expect } from 'vitest';
import { toCsv } from '../src/services/tax-export/csv.js';

describe('toCsv', () => {
  it('joins columns and rows with CRLF', () => {
    const out = toCsv(['A', 'B'], [['1', '2'], ['3', '4']]);
    expect(out).toBe('A,B\r\n1,2\r\n3,4');
  });

  it('escapes commas, quotes and newlines (RFC 4180)', () => {
    const out = toCsv(['X'], [['a,b'], ['he said "hi"'], ['line1\nline2']]);
    expect(out).toBe('X\r\n"a,b"\r\n"he said ""hi"""\r\n"line1\nline2"');
  });

  it('does not prepend a BOM', () => {
    const out = toCsv(['X'], []);
    expect(out.charCodeAt(0)).not.toBe(0xfeff);
    expect(out).toBe('X');
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test --workspace=backend -- tests/tax-export-csv.test.ts`
Expected: FAIL — cannot find module `csv.js`.

- [ ] **Step 3: Write the implementation**

```ts
// backend/src/services/tax-export/csv.ts
// Generic RFC-4180 CSV serializer. Knows nothing about tax or Koinly — it just
// turns a columns + rows matrix of pre-formatted strings into a CSV string.

export function toCsv(columns: string[], rows: string[][]): string {
  return [columns, ...rows].map((row) => row.map(escapeCell).join(',')).join('\r\n');
}

// Wrap in double quotes only when the value contains a delimiter, quote, or
// newline; internal quotes are doubled. No BOM (Koinly chokes on a BOM header).
function escapeCell(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npm test --workspace=backend -- tests/tax-export-csv.test.ts`
Expected: PASS (3 tests).

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/tax-export/csv.ts backend/tests/tax-export-csv.test.ts
git commit -m "feat(tax-export): generic RFC-4180 CSV serializer"
```

---

## Task 2: IR types + classifier (`events.ts`)

**Files:**
- Create: `backend/src/services/tax-export/events.ts`
- Test: `backend/tests/tax-export-events.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
// backend/tests/tax-export-events.test.ts
import { describe, it, expect } from 'vitest';
import { tagForType, isFeeLeg } from '../src/services/tax-export/events.js';

describe('tagForType', () => {
  it('tags staking rewards as income', () => {
    expect(tagForType('STAKE_REWARD')).toBe('staking_reward');
    expect(tagForType('REWARD')).toBe('staking_reward');
  });
  it('tags bridge protocols', () => {
    expect(tagForType('WORMHOLE')).toBe('bridge');
    expect(tagForType('MAYAN_FINANCE')).toBe('bridge');
    expect(tagForType('BRIDGE')).toBe('bridge');
  });
  it('tags fee/system types', () => {
    expect(tagForType('FEE')).toBe('fee');
    expect(tagForType('CREATE_LOOKUP_TABLE')).toBe('fee');
  });
  it('returns null for plain transfers and swaps', () => {
    expect(tagForType('TRANSFER')).toBeNull();
    expect(tagForType('SWAP')).toBeNull();
  });
});

describe('isFeeLeg', () => {
  it('flags rent-overhead and FEE legs', () => {
    expect(isFeeLeg({ type: 'TRANSFER', isRentOverhead: true })).toBe(true);
    expect(isFeeLeg({ type: 'FEE', isRentOverhead: false })).toBe(true);
    expect(isFeeLeg({ type: 'EXTEND_LOOKUP_TABLE', isRentOverhead: false })).toBe(true);
  });
  it('does not flag economic legs', () => {
    expect(isFeeLeg({ type: 'SWAP', isRentOverhead: false })).toBe(false);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test --workspace=backend -- tests/tax-export-events.test.ts`
Expected: FAIL — cannot find module `events.js`.

- [ ] **Step 3: Write the implementation**

```ts
// backend/src/services/tax-export/events.ts
// Format-neutral intermediate representation (IR) for the tax-export engine.
// `EventKind` + `tag` are the semantic denominator every output format maps
// into its own vocabulary; no Koinly-specific strings live here.
import { SYSTEM_TX_TYPES } from '../../lib/system-tx-types.js';

export type EventKind = 'trade' | 'deposit' | 'withdrawal' | 'income' | 'fee_only';
export type EventTag = 'staking_reward' | 'airdrop' | 'bridge' | 'interest' | 'fee' | null;

export interface AssetLeg {
  amount: string;
  currency: string;
  mint: string;
}

export interface FeeLeg {
  amount: string;
  currency: string;
}

export interface TaxEvent {
  ts: Date;
  kind: EventKind;
  sent?: AssetLeg;
  received?: AssetLeg;
  fee?: FeeLeg;
  netWorthUsd?: string;
  sourceType: string;
  tag: EventTag;
  counterparty?: string;
  txHash: string;
}

export type CaveatKind = 'no_price' | 'multi_asset_split' | 'skipped_hidden' | 'ambiguous_symbol';

export interface Caveat {
  kind: CaveatKind;
  message: string;
  txHash?: string;
}

export const BRIDGE_TYPES = new Set<string>([
  'BRIDGE', 'WORMHOLE', 'MAYAN', 'MAYAN_FINANCE', 'DEBRIDGE',
  'ALLBRIDGE', 'PORTAL', 'PORTAL_BRIDGE',
]);

// STAKE_REWARD is not produced yet (depends on the getInflationReward feature);
// mapped ahead of time so reward ingestion needs no export change.
export const INCOME_TYPES = new Set<string>(['STAKE_REWARD', 'REWARD']);

export const FEE_TYPES = new Set<string>(['FEE', ...SYSTEM_TX_TYPES]);

export function tagForType(type: string): EventTag {
  if (INCOME_TYPES.has(type)) return 'staking_reward';
  if (BRIDGE_TYPES.has(type)) return 'bridge';
  if (FEE_TYPES.has(type)) return 'fee';
  return null;
}

export function isFeeLeg(row: { type: string; isRentOverhead: boolean }): boolean {
  return row.isRentOverhead || FEE_TYPES.has(row.type);
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npm test --workspace=backend -- tests/tax-export-events.test.ts`
Expected: PASS (6 tests).

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/tax-export/events.ts backend/tests/tax-export-events.test.ts
git commit -m "feat(tax-export): IR types + sourceType classifier"
```

---

## Task 3: Extraction core — `buildTaxEvents` (pure)

**Files:**
- Create: `backend/src/services/tax-export/extract.ts`
- Test: `backend/tests/tax-export-extract.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
// backend/tests/tax-export-extract.test.ts
import { describe, it, expect } from 'vitest';
import { buildTaxEvents, type LedgerRow } from '../src/services/tax-export/extract.js';

const SOL = 'So11111111111111111111111111111111111111111';
const WSOL = 'So11111111111111111111111111111111111111112';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const WIF = 'EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm';

function row(over: Partial<LedgerRow>): LedgerRow {
  return {
    signature: 'sig1', blockTime: new Date('2026-03-01T10:00:00Z'),
    direction: 'in', fromAddress: 'FROM', toAddress: 'TO',
    mint: USDC, symbol: 'USDC', amount: '100', priceUsd: '1',
    type: 'TRANSFER', isSpam: false, isBlocked: false, visible: true,
    isRentOverhead: false, ...over,
  };
}

describe('buildTaxEvents', () => {
  it('maps a simple incoming transfer to a deposit', () => {
    const { events } = buildTaxEvents([row({ direction: 'in' })]);
    expect(events).toHaveLength(1);
    expect(events[0]!.kind).toBe('deposit');
    expect(events[0]!.received).toMatchObject({ currency: 'USDC', amount: '100' });
    expect(events[0]!.sent).toBeUndefined();
  });

  it('maps a simple outgoing transfer to a withdrawal', () => {
    const { events } = buildTaxEvents([row({ direction: 'out', toAddress: 'EXCH' })]);
    expect(events[0]!.kind).toBe('withdrawal');
    expect(events[0]!.sent).toMatchObject({ currency: 'USDC' });
  });

  it('collapses a swap (1 out + 1 in) into a single trade', () => {
    const { events } = buildTaxEvents([
      row({ signature: 's', type: 'SWAP', direction: 'out', mint: SOL, symbol: 'SOL', amount: '1.5', priceUsd: '150' }),
      row({ signature: 's', type: 'SWAP', direction: 'in', mint: USDC, amount: '225', priceUsd: '1' }),
    ]);
    expect(events).toHaveLength(1);
    expect(events[0]!.kind).toBe('trade');
    expect(events[0]!.sent).toMatchObject({ currency: 'SOL', amount: '1.5' });
    expect(events[0]!.received).toMatchObject({ currency: 'USDC', amount: '225' });
    expect(events[0]!.netWorthUsd).toBe('225');
  });

  it('collapses SOL + wSOL legs into one SOL leg', () => {
    const { events } = buildTaxEvents([
      row({ signature: 's', direction: 'in', mint: SOL, symbol: 'SOL', amount: '1', priceUsd: '150' }),
      row({ signature: 's', direction: 'in', mint: WSOL, symbol: 'wSOL', amount: '2', priceUsd: '150' }),
    ]);
    expect(events).toHaveLength(1);
    expect(events[0]!.received).toMatchObject({ currency: 'SOL', amount: '3' });
  });

  it('splits a multi-mint tx: largest pair trades, leftover is a separate row', () => {
    const { events, caveats } = buildTaxEvents([
      row({ signature: 'm', type: 'SWAP', direction: 'out', mint: SOL, symbol: 'SOL', amount: '1.5', priceUsd: '150' }),
      row({ signature: 'm', type: 'SWAP', direction: 'in', mint: USDC, amount: '225', priceUsd: '1' }),
      row({ signature: 'm', type: 'SWAP', direction: 'in', mint: WIF, symbol: 'WIF', amount: '500', priceUsd: null }),
    ]);
    expect(events).toHaveLength(2);
    const trade = events.find((e) => e.kind === 'trade')!;
    const extra = events.find((e) => e.kind === 'deposit')!;
    expect(trade.received!.currency).toBe('USDC');
    expect(extra.received!.currency).toBe('WIF');
    expect(trade.txHash).toBe(extra.txHash);
    expect(caveats.some((c) => c.kind === 'multi_asset_split')).toBe(true);
  });

  it('maps staking rewards to income', () => {
    const { events } = buildTaxEvents([
      row({ signature: 'r', type: 'STAKE_REWARD', direction: 'in', mint: SOL, symbol: 'SOL', amount: '0.01', priceUsd: '150' }),
    ]);
    expect(events[0]!.kind).toBe('income');
    expect(events[0]!.tag).toBe('staking_reward');
  });

  it('routes rent-overhead legs into the fee column, not into sent/received', () => {
    const { events } = buildTaxEvents([
      row({ signature: 'f', type: 'SWAP', direction: 'out', mint: SOL, symbol: 'SOL', amount: '1', priceUsd: '150' }),
      row({ signature: 'f', type: 'SWAP', direction: 'in', mint: USDC, amount: '150', priceUsd: '1' }),
      row({ signature: 'f', direction: 'out', mint: SOL, symbol: 'SOL', amount: '0.00204', priceUsd: '150', isRentOverhead: true }),
    ]);
    const trade = events.find((e) => e.kind === 'trade')!;
    expect(trade.sent!.amount).toBe('1');
    expect(trade.fee).toMatchObject({ currency: 'SOL', amount: '0.00204' });
  });

  it('excludes spam / blocked / invisible rows and records a caveat', () => {
    const { events, caveats } = buildTaxEvents([
      row({ signature: 'a', isSpam: true }),
      row({ signature: 'b', isBlocked: true }),
      row({ signature: 'c', visible: false }),
      row({ signature: 'd' }),
    ]);
    expect(events).toHaveLength(1);
    expect(caveats.find((c) => c.kind === 'skipped_hidden')?.message).toContain('3');
  });

  it('pins stablecoins to $1 and leaves Net Worth blank for unpriced mints', () => {
    const stable = buildTaxEvents([row({ signature: 's1', mint: USDC, amount: '50', priceUsd: null })]);
    expect(stable.events[0]!.netWorthUsd).toBe('50');

    const unpriced = buildTaxEvents([row({ signature: 's2', mint: WIF, symbol: 'WIF', amount: '500', priceUsd: null })]);
    expect(unpriced.events[0]!.netWorthUsd).toBeUndefined();
    expect(unpriced.caveats.some((c) => c.kind === 'no_price')).toBe(true);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test --workspace=backend -- tests/tax-export-extract.test.ts`
Expected: FAIL — cannot find module `extract.js`.

- [ ] **Step 3: Write the implementation**

```ts
// backend/src/services/tax-export/extract.ts
// Ledger rows → format-neutral TaxEvent[]. Two surfaces:
//   buildTaxEvents(rows) — pure transform (netting + multi-mint split), tested
//   extract(userId, filter) — DB query + counterparty labels, then buildTaxEvents
import { and, asc, eq, gte, inArray, lt } from 'drizzle-orm';
import { getDb } from '../../db/db.js';
import { transfers, contacts } from '../../db/schema.js';
import { USD_STABLE_MINTS } from '../../adapters/prices.js';
import { lookupKnownAddresses } from '../known-addresses.js';
import {
  isFeeLeg, tagForType,
  type TaxEvent, type Caveat, type EventKind, type AssetLeg,
} from './events.js';

const SOL_MINTS = new Set<string>([
  'So11111111111111111111111111111111111111111', // Helius native pseudo-mint
  'So11111111111111111111111111111111111111112', // wSOL
]);
const SOL_CANONICAL = 'So11111111111111111111111111111111111111111';

export interface LedgerRow {
  signature: string;
  blockTime: Date;
  direction: 'in' | 'out';
  fromAddress: string;
  toAddress: string;
  mint: string;
  symbol: string | null;
  amount: string;
  priceUsd: string | null;
  type: string;
  isSpam: boolean;
  isBlocked: boolean;
  visible: boolean;
  isRentOverhead: boolean;
}

export interface BuildResult {
  events: TaxEvent[];
  caveats: Caveat[];
}

function normalizeMint(mint: string): string {
  return SOL_MINTS.has(mint) ? SOL_CANONICAL : mint;
}

function currencyFor(mint: string, symbol: string | null): string {
  if (SOL_MINTS.has(mint)) return 'SOL';
  if (symbol && symbol.trim()) return symbol.trim();
  return `${mint.slice(0, 4)}..${mint.slice(-4)}`;
}

// USD valuation: stablecoins pinned to $1; otherwise use stored historical
// price. Null when we cannot value the leg (Net Worth left blank for Koinly).
function legUsd(mint: string, amount: number, priceUsd: string | null): number | null {
  if (USD_STABLE_MINTS.has(mint)) return amount;
  if (priceUsd !== null && priceUsd !== '') return amount * Number(priceUsd);
  return null;
}

interface NetLeg { mint: string; currency: string; amount: number; usd: number | null }

export function buildTaxEvents(
  rows: LedgerRow[],
  opts: { labels?: Map<string, string> } = {},
): BuildResult {
  const labels = opts.labels ?? new Map<string, string>();
  const events: TaxEvent[] = [];
  const caveats: Caveat[] = [];

  // 1. Drop hidden rows (real movements but not part of the taxable ledger).
  let skipped = 0;
  const kept: LedgerRow[] = [];
  for (const r of rows) {
    if (r.isSpam || r.isBlocked || !r.visible) { skipped += 1; continue; }
    kept.push(r);
  }
  if (skipped > 0) {
    caveats.push({ kind: 'skipped_hidden', message: `${skipped} spam/blocked/hidden row(s) excluded from the export.` });
  }

  // 2. Group by signature, first-seen order preserved.
  const groups = new Map<string, LedgerRow[]>();
  for (const r of kept) {
    const g = groups.get(r.signature);
    if (g) g.push(r);
    else groups.set(r.signature, [r]);
  }

  const symbolMints = new Map<string, Set<string>>();

  for (const [signature, gRows] of groups) {
    const feeRows = gRows.filter(isFeeLeg);
    const econRows = gRows.filter((r) => !isFeeLeg(r));

    let fee: { amount: string; currency: string } | undefined;
    if (feeRows.length > 0) {
      const sum = feeRows.reduce((acc, r) => acc + Number(r.amount), 0);
      if (sum > 0) fee = { amount: String(sum), currency: 'SOL' };
    }

    // Net per normalized mint across both directions.
    const net = new Map<string, { mint: string; currency: string; in: number; out: number; priceUsd: string | null }>();
    for (const r of econRows) {
      const mint = normalizeMint(r.mint);
      const currency = currencyFor(r.mint, r.symbol);
      const entry = net.get(mint) ?? { mint, currency, in: 0, out: 0, priceUsd: r.priceUsd };
      if (r.direction === 'in') entry.in += Number(r.amount);
      else entry.out += Number(r.amount);
      if (entry.priceUsd === null && r.priceUsd !== null) entry.priceUsd = r.priceUsd;
      net.set(mint, entry);
      const seen = symbolMints.get(currency) ?? new Set<string>();
      seen.add(mint);
      symbolMints.set(currency, seen);
    }

    const netOut: NetLeg[] = [];
    const netIn: NetLeg[] = [];
    for (const e of net.values()) {
      const residual = e.in - e.out;
      if (Math.abs(residual) < 1e-12) continue;
      if (residual > 0) netIn.push({ mint: e.mint, currency: e.currency, amount: residual, usd: legUsd(e.mint, residual, e.priceUsd) });
      else netOut.push({ mint: e.mint, currency: e.currency, amount: -residual, usd: legUsd(e.mint, -residual, e.priceUsd) });
    }

    const groupType = econRows[0]?.type ?? gRows[0]!.type;
    const tag = tagForType(groupType);
    const ts = gRows[0]!.blockTime;
    const cpRow = econRows[0] ?? gRows[0]!;
    const cpAddr = cpRow.direction === 'in' ? cpRow.fromAddress : cpRow.toAddress;
    const counterparty = labels.get(cpAddr) ?? (cpAddr || undefined);

    // Priced legs win the "primary" slot (null usd sorts last).
    const byUsd = (a: NetLeg, b: NetLeg): number => (b.usd ?? -1) - (a.usd ?? -1);
    netOut.sort(byUsd);
    netIn.sort(byUsd);

    const base = { ts, sourceType: groupType, tag, counterparty, txHash: signature };
    let feeAttached = false;
    const attachFee = (ev: TaxEvent): TaxEvent => {
      if (fee && !feeAttached) { ev.fee = fee; feeAttached = true; }
      return ev;
    };
    const toLeg = (l: NetLeg): AssetLeg => ({ amount: String(l.amount), currency: l.currency, mint: l.mint });
    const usdStr = (n: number | null): string | undefined => (n === null ? undefined : String(n));
    const withNet = (l: NetLeg): { netWorthUsd?: string } => {
      const s = usdStr(l.usd);
      return s ? { netWorthUsd: s } : {};
    };

    if (netOut.length === 0 && netIn.length === 0) {
      if (fee) { events.push({ ...base, kind: 'fee_only', tag: 'fee', fee }); feeAttached = true; }
    } else if (netOut.length > 0 && netIn.length > 0) {
      const pOut = netOut[0]!;
      const pIn = netIn[0]!;
      const netWorthUsd = usdStr(pOut.usd ?? pIn.usd ?? null);
      events.push(attachFee({ ...base, kind: 'trade', sent: toLeg(pOut), received: toLeg(pIn), ...(netWorthUsd ? { netWorthUsd } : {}) }));
      for (const l of netOut.slice(1)) events.push(attachFee({ ...base, kind: 'withdrawal', sent: toLeg(l), ...withNet(l) }));
      for (const l of netIn.slice(1)) events.push(attachFee({ ...base, kind: 'deposit', received: toLeg(l), ...withNet(l) }));
      if (netOut.length + netIn.length > 2) {
        caveats.push({ kind: 'multi_asset_split', message: `Transaction touched ${netOut.length + netIn.length} assets; split into extra row(s).`, txHash: signature });
      }
    } else if (netIn.length > 0) {
      const first = netIn[0]!;
      const kind: EventKind = tag === 'staking_reward' ? 'income' : 'deposit';
      events.push(attachFee({ ...base, kind, received: toLeg(first), ...withNet(first) }));
      for (const l of netIn.slice(1)) events.push(attachFee({ ...base, kind: 'deposit', received: toLeg(l), ...withNet(l) }));
      if (netIn.length > 1) {
        caveats.push({ kind: 'multi_asset_split', message: `Transaction received ${netIn.length} assets; split into separate rows.`, txHash: signature });
      }
    } else {
      for (const l of netOut) events.push(attachFee({ ...base, kind: 'withdrawal', sent: toLeg(l), ...withNet(l) }));
      if (netOut.length > 1) {
        caveats.push({ kind: 'multi_asset_split', message: `Transaction sent ${netOut.length} assets; split into separate rows.`, txHash: signature });
      }
    }

    if ([...netOut, ...netIn].some((l) => l.usd === null)) {
      caveats.push({ kind: 'no_price', message: `No USD price for one or more assets in ${signature.slice(0, 8)}…; Net Worth left blank.`, txHash: signature });
    }
  }

  for (const [symbol, mints] of symbolMints) {
    if (mints.size > 1 && symbol !== 'SOL') {
      caveats.push({ kind: 'ambiguous_symbol', message: `Symbol "${symbol}" maps to ${mints.size} different mints; Koinly may mis-price it.` });
    }
  }

  return { events, caveats };
}

export interface ExtractFilter {
  walletIds?: string[]; // undefined / empty = all the user's wallets
  from?: Date;          // inclusive lower bound
  to?: Date;            // exclusive upper bound
}

export async function extract(userId: string, filter: ExtractFilter): Promise<BuildResult> {
  const db = getDb();
  const where = [eq(transfers.userId, userId)];
  if (filter.walletIds && filter.walletIds.length > 0) where.push(inArray(transfers.walletId, filter.walletIds));
  if (filter.from) where.push(gte(transfers.blockTime, filter.from));
  if (filter.to) where.push(lt(transfers.blockTime, filter.to));

  const rows = await db
    .select()
    .from(transfers)
    .where(and(...where))
    .orderBy(asc(transfers.blockTime), asc(transfers.signature), asc(transfers.id));

  const ledger: LedgerRow[] = rows.map((r) => ({
    signature: r.signature,
    blockTime: r.blockTime instanceof Date ? r.blockTime : new Date(r.blockTime as unknown as string),
    direction: r.direction === 'out' ? 'out' : 'in',
    fromAddress: r.fromAddress,
    toAddress: r.toAddress,
    mint: r.mint,
    symbol: r.symbol,
    amount: r.amount,
    priceUsd: r.priceUsd,
    type: r.type,
    isSpam: r.isSpam,
    isBlocked: r.isBlocked,
    visible: r.visible,
    isRentOverhead: r.isRentOverhead,
  }));

  // Resolve counterparty labels: user contacts → curated known addresses.
  const addrs = new Set<string>();
  for (const r of ledger) addrs.add(r.direction === 'in' ? r.fromAddress : r.toAddress);
  const labels = new Map<string, string>();
  if (addrs.size > 0) {
    const list = [...addrs].filter(Boolean);
    const contactRows = await db
      .select({ address: contacts.address, label: contacts.label })
      .from(contacts)
      .where(and(eq(contacts.userId, userId), inArray(contacts.address, list)));
    for (const c of contactRows) labels.set(c.address, c.label);
    const unresolved = list.filter((a) => !labels.has(a));
    if (unresolved.length > 0) {
      const known = await lookupKnownAddresses(unresolved);
      for (const [addr, info] of known) labels.set(addr, info.name);
    }
  }

  return buildTaxEvents(ledger, { labels });
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npm test --workspace=backend -- tests/tax-export-extract.test.ts`
Expected: PASS (9 tests).

- [ ] **Step 5: Typecheck**

Run: `npm run typecheck`
Expected: no errors.

- [ ] **Step 6: Commit**

```bash
git add backend/src/services/tax-export/extract.ts backend/tests/tax-export-extract.test.ts
git commit -m "feat(tax-export): ledger extraction — netting, multi-mint split, caveats"
```

---

## Task 4: Koinly formatter + registry

**Files:**
- Create: `backend/src/services/tax-export/formats/koinly.ts`
- Create: `backend/src/services/tax-export/formats/registry.ts`
- Test: `backend/tests/tax-export-koinly.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
// backend/tests/tax-export-koinly.test.ts
import { describe, it, expect } from 'vitest';
import { koinly } from '../src/services/tax-export/formats/koinly.js';
import { getFormatter, FORMAT_IDS } from '../src/services/tax-export/formats/registry.js';
import type { TaxEvent } from '../src/services/tax-export/events.js';

const KOINLY_HEADER = [
  'Date', 'Sent Amount', 'Sent Currency', 'Received Amount', 'Received Currency',
  'Fee Amount', 'Fee Currency', 'Net Worth Amount', 'Net Worth Currency',
  'Label', 'Description', 'TxHash',
];

function ev(over: Partial<TaxEvent>): TaxEvent {
  return { ts: new Date('2026-05-14T17:42:55Z'), kind: 'deposit', sourceType: 'TRANSFER', tag: null, txHash: 'h', ...over };
}

describe('koinly formatter', () => {
  it('emits the fixed 12-column header in order', () => {
    const { columns } = koinly.build([]);
    expect(columns).toEqual(KOINLY_HEADER);
  });

  it('formats a trade row with the swap label and UTC date', () => {
    const { rows } = koinly.build([ev({
      kind: 'trade', sourceType: 'SWAP',
      sent: { amount: '1.5', currency: 'SOL', mint: 'm1' },
      received: { amount: '225', currency: 'USDC', mint: 'm2' },
      netWorthUsd: '225', counterparty: 'Jupiter v6', txHash: 'sig',
    })]);
    expect(rows[0]).toEqual([
      '2026-05-14 17:42:55 UTC', '1.5', 'SOL', '225', 'USDC',
      '', '', '225', 'USD', 'swap', 'SWAP · Jupiter v6', 'sig',
    ]);
  });

  it('labels staking-reward income as reward and airdrops as airdrop', () => {
    const reward = koinly.build([ev({ kind: 'income', tag: 'staking_reward' })]).rows[0]!;
    expect(reward[9]).toBe('reward');
    const airdrop = koinly.build([ev({ kind: 'deposit', tag: 'airdrop' })]).rows[0]!;
    expect(airdrop[9]).toBe('airdrop');
  });

  it('leaves both Net Worth columns blank when unpriced', () => {
    const row = koinly.build([ev({ received: { amount: '500', currency: 'WIF', mint: 'm' } })]).rows[0]!;
    expect(row[7]).toBe('');
    expect(row[8]).toBe('');
  });

  it('orders rows chronologically, trade before split siblings of one tx', () => {
    const { rows } = koinly.build([
      ev({ ts: new Date('2026-05-02T00:00:00Z'), kind: 'deposit', txHash: 'b' }),
      ev({ ts: new Date('2026-05-01T00:00:00Z'), kind: 'deposit', txHash: 'a' }),
      ev({ ts: new Date('2026-05-01T00:00:00Z'), kind: 'trade', txHash: 'a' }),
    ]);
    expect(rows.map((r) => [r[0], r[9] || r[10]])).toEqual([
      ['2026-05-01 00:00:00 UTC', 'swap'],     // trade first within tx a
      ['2026-05-01 00:00:00 UTC', 'TRANSFER'], // then its deposit
      ['2026-05-02 00:00:00 UTC', 'TRANSFER'],
    ]);
  });
});

describe('formatter registry', () => {
  it('resolves koinly and lists ids', () => {
    expect(getFormatter('koinly')).toBe(koinly);
    expect(FORMAT_IDS).toContain('koinly');
  });
  it('returns undefined for unknown formats', () => {
    expect(getFormatter('nope')).toBeUndefined();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test --workspace=backend -- tests/tax-export-koinly.test.ts`
Expected: FAIL — cannot find module `koinly.js`.

- [ ] **Step 3: Write the formatter**

```ts
// backend/src/services/tax-export/formats/koinly.ts
// Koinly Universal CSV formatter. Maps the neutral TaxEvent IR into Koinly's
// 12-column schema; Koinly-specific label strings live only here.
import type { TaxEvent, EventKind, EventTag } from '../events.js';

export interface FormatterContext {
  label: string; // wallet label or "all"
  range: string; // "2025" or "from_to" or "all"
}

export interface Formatter {
  id: string;
  filename: (ctx: FormatterContext) => string;
  build: (events: TaxEvent[]) => { columns: string[]; rows: string[][] };
}

const COLUMNS = [
  'Date', 'Sent Amount', 'Sent Currency', 'Received Amount', 'Received Currency',
  'Fee Amount', 'Fee Currency', 'Net Worth Amount', 'Net Worth Currency',
  'Label', 'Description', 'TxHash',
];

function koinlyDate(ts: Date): string {
  // 2026-05-14T17:42:55.000Z → 2026-05-14 17:42:55 UTC
  return `${ts.toISOString().slice(0, 19).replace('T', ' ')} UTC`;
}

function koinlyLabel(kind: EventKind, tag: EventTag): string {
  if (kind === 'trade') return 'swap';
  if (kind === 'income' && tag === 'staking_reward') return 'reward';
  if (kind === 'income' && tag === 'interest') return 'interest';
  if (kind === 'deposit' && tag === 'airdrop') return 'airdrop';
  return '';
}

// Trade sorts before its split siblings sharing the same signature.
function kindRank(kind: EventKind): number {
  return kind === 'trade' ? 0 : 1;
}

export const koinly: Formatter = {
  id: 'koinly',
  filename: (ctx) => `chainbook-koinly-${ctx.label}-${ctx.range}.csv`,
  build(events) {
    const sorted = [...events].sort((a, b) =>
      a.ts.getTime() - b.ts.getTime()
      || a.txHash.localeCompare(b.txHash)
      || kindRank(a.kind) - kindRank(b.kind));

    const rows = sorted.map((e) => [
      koinlyDate(e.ts),
      e.sent?.amount ?? '', e.sent?.currency ?? '',
      e.received?.amount ?? '', e.received?.currency ?? '',
      e.fee?.amount ?? '', e.fee?.currency ?? '',
      e.netWorthUsd ?? '', e.netWorthUsd ? 'USD' : '',
      koinlyLabel(e.kind, e.tag),
      e.counterparty ? `${e.sourceType} · ${e.counterparty}` : e.sourceType,
      e.txHash,
    ]);

    return { columns: COLUMNS, rows };
  },
};
```

- [ ] **Step 4: Write the registry**

```ts
// backend/src/services/tax-export/formats/registry.ts
// Single place every output format is registered. Add a format = a new file
// here + one Map entry; the extraction layer is untouched.
import { koinly, type Formatter } from './koinly.js';

export const FORMATTERS = new Map<string, Formatter>([[koinly.id, koinly]]);

export function getFormatter(id: string): Formatter | undefined {
  return FORMATTERS.get(id);
}

export const FORMAT_IDS: string[] = [...FORMATTERS.keys()];
```

- [ ] **Step 5: Run test to verify it passes**

Run: `npm test --workspace=backend -- tests/tax-export-koinly.test.ts`
Expected: PASS (7 tests).

- [ ] **Step 6: Commit**

```bash
git add backend/src/services/tax-export/formats backend/tests/tax-export-koinly.test.ts
git commit -m "feat(tax-export): Koinly Universal CSV formatter + registry"
```

---

## Task 5: Route `GET /api/reports/export` + mount

**Files:**
- Create: `backend/src/routes/reports.ts`
- Modify: `backend/src/app.ts` (import + mount)
- Test: `backend/tests/reports-route.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
// backend/tests/reports-route.test.ts
import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';
import { setupTestDb } from './helpers/test-db.js';
import { getDb } from '../src/db/db.js';
import { users, wallets, transfers } from '../src/db/schema.js';
import { createApp } from '../src/app.js';
import { signToken } from '../src/middleware/auth.js';

const SOL = 'So11111111111111111111111111111111111111111';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

let app: ReturnType<typeof createApp>;
let token = '';
let walletId = '';
let otherWalletId = '';

beforeAll(async () => {
  process.env['JWT_SECRET'] = 'test-secret';
  await setupTestDb();
  app = createApp();
  const db = getDb();
  const [u] = await db.insert(users).values({ email: 'tax@example.com', passwordHash: 'x' }).returning();
  const [other] = await db.insert(users).values({ email: 'other@example.com', passwordHash: 'x' }).returning();
  token = signToken({ userId: u!.id, email: u!.email });
  const [w] = await db.insert(wallets).values({ userId: u!.id, address: 'Aaa', label: 'Main wallet', color: 'slate' }).returning();
  const [ow] = await db.insert(wallets).values({ userId: other!.id, address: 'Bbb', label: 'Theirs', color: 'slate' }).returning();
  walletId = w!.id;
  otherWalletId = ow!.id;

  await db.insert(transfers).values([
    {
      userId: u!.id, walletId: w!.id, signature: 'swap1',
      blockTime: new Date('2025-06-01T10:00:00Z'), direction: 'out',
      fromAddress: 'X', toAddress: 'JUP', mint: SOL, symbol: 'SOL',
      amount: '1.5', amountRaw: '1500000000', decimals: 9, type: 'SWAP',
      priceUsd: '150', blockchain: 'solana', source: 'manual',
    },
    {
      userId: u!.id, walletId: w!.id, signature: 'swap1',
      blockTime: new Date('2025-06-01T10:00:00Z'), direction: 'in',
      fromAddress: 'JUP', toAddress: 'X', mint: USDC, symbol: 'USDC',
      amount: '225', amountRaw: '225000000', decimals: 6, type: 'SWAP',
      priceUsd: '1', blockchain: 'solana', source: 'manual',
    },
    {
      userId: u!.id, walletId: w!.id, signature: 'old1',
      blockTime: new Date('2024-12-31T10:00:00Z'), direction: 'in',
      fromAddress: 'Y', toAddress: 'X', mint: USDC, symbol: 'USDC',
      amount: '10', amountRaw: '10000000', decimals: 6, type: 'TRANSFER',
      priceUsd: '1', blockchain: 'solana', source: 'manual',
    },
  ]);
});

describe('GET /api/reports/export', () => {
  it('requires auth', async () => {
    const res = await request(app).get('/api/reports/export');
    expect(res.status).toBe(401);
  });

  it('returns a Koinly CSV attachment for the tax year', async () => {
    const res = await request(app)
      .get('/api/reports/export?format=koinly&year=2025')
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/csv');
    expect(res.headers['content-disposition']).toContain('chainbook-koinly-Main_wallet-2025.csv');
    const lines = res.text.split('\r\n');
    expect(lines[0]).toBe('Date,Sent Amount,Sent Currency,Received Amount,Received Currency,Fee Amount,Fee Currency,Net Worth Amount,Net Worth Currency,Label,Description,TxHash');
    // 2025 filter excludes the 2024 row → exactly one data row (the swap).
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain('swap');
    expect(lines[1]).toContain('swap1');
  });

  it('rejects year + from/to together', async () => {
    const res = await request(app)
      .get('/api/reports/export?year=2025&from=2025-01-01')
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(400);
  });

  it('rejects an unknown format', async () => {
    const res = await request(app)
      .get('/api/reports/export?format=nope')
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(400);
  });

  it('forbids exporting another user\'s wallet', async () => {
    const res = await request(app)
      .get(`/api/reports/export?walletIds=${otherWalletId}`)
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(403);
  });

  it('returns caveats as JSON when caveats=1', async () => {
    const res = await request(app)
      .get('/api/reports/export?year=2025&caveats=1')
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('application/json');
    expect(Array.isArray(res.body.caveats)).toBe(true);
  });

  it('returns a header-only file with caveat count 0 for an empty period', async () => {
    const res = await request(app)
      .get('/api/reports/export?year=2030')
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.headers['x-chainbook-caveats']).toBe('0');
    expect(res.text.split('\r\n')).toHaveLength(1); // header only
  });
});
```

> Note: this test imports `signToken` from `middleware/auth.js`. Before writing the route, confirm the export exists:
> Run: `grep -n "signToken" backend/src/middleware/auth.ts`
> If the helper has a different name (e.g. `issueToken`), use that name in the test instead. Do NOT add a new export — reuse whatever the auth middleware already provides.

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test --workspace=backend -- tests/reports-route.test.ts`
Expected: FAIL — 404 on `/api/reports/export` (route not mounted).

- [ ] **Step 3: Write the route**

```ts
// backend/src/routes/reports.ts
// Tax-export endpoint. Thin: validate (zod) → pick formatter → extract → stream
// CSV. All business logic lives in services/tax-export/*.
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { and, eq, inArray } from 'drizzle-orm';
import { getDb } from '../db/db.js';
import { wallets } from '../db/schema.js';
import { extract } from '../services/tax-export/extract.js';
import { getFormatter, FORMAT_IDS } from '../services/tax-export/formats/registry.js';
import { toCsv } from '../services/tax-export/csv.js';

const router = Router();

const querySchema = z
  .object({
    format: z.string().default('koinly'),
    year: z.coerce.number().int().min(2009).max(2100).optional(),
    from: z.string().optional(),
    to: z.string().optional(),
    walletIds: z.string().optional(),
    caveats: z.string().optional(),
  })
  .refine((q) => !(q.year !== undefined && (q.from !== undefined || q.to !== undefined)), {
    message: 'Specify either `year` or `from`/`to`, not both.',
  });

router.get('/export', async (req: Request, res: Response) => {
  const userId = req.auth!.userId;
  const parsed = querySchema.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: 'Validation failed', details: parsed.error.errors });
    return;
  }
  const q = parsed.data;

  const formatter = getFormatter(q.format);
  if (!formatter) {
    res.status(400).json({ error: `Unknown format. Available: ${FORMAT_IDS.join(', ')}` });
    return;
  }

  // Resolve period.
  let from: Date | undefined;
  let to: Date | undefined;
  let range = 'all';
  if (q.year !== undefined) {
    from = new Date(Date.UTC(q.year, 0, 1));
    to = new Date(Date.UTC(q.year + 1, 0, 1));
    range = String(q.year);
  } else if (q.from !== undefined || q.to !== undefined) {
    from = q.from ? new Date(q.from) : undefined;
    to = q.to ? new Date(q.to) : undefined;
    range = `${q.from ?? 'start'}_${q.to ?? 'end'}`;
  }

  // Resolve + authorize wallets.
  const db = getDb();
  let walletIds: string[] | undefined;
  let label = 'all';
  if (q.walletIds) {
    walletIds = q.walletIds.split(',').map((s) => s.trim()).filter(Boolean);
    if (walletIds.length > 0) {
      const owned = await db
        .select({ id: wallets.id, label: wallets.label })
        .from(wallets)
        .where(and(eq(wallets.userId, userId), inArray(wallets.id, walletIds)));
      if (owned.length !== walletIds.length) {
        res.status(403).json({ error: 'One or more wallets do not belong to you.' });
        return;
      }
      if (owned.length === 1) label = owned[0]!.label.replace(/[^\w.-]+/g, '_');
    }
  }

  try {
    const { events, caveats } = await extract(userId, { walletIds, from, to });

    if (q.caveats === '1') {
      res.json({ caveats });
      return;
    }

    const { columns, rows } = formatter.build(events);
    const buf = Buffer.from(toCsv(columns, rows), 'utf8');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${formatter.filename({ label, range })}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Chainbook-Caveats', String(caveats.length));
    res.setHeader('Content-Length', String(buf.length));
    res.end(buf);
  } catch (err) {
    console.error('Reports export error:', err);
    res.status(500).json({ error: 'Failed to generate export' });
  }
});

export default router;
```

- [ ] **Step 4: Mount the route in `app.ts`**

In `backend/src/app.ts`, add the import next to the other route imports (after the `dashboardRoutes` import line):

```ts
import dashboardRoutes from './routes/dashboard.js';
import reportsRoutes from './routes/reports.js';
import adminRoutes from './routes/admin.js';
```

And mount it next to the others (after the `dashboard` mount line):

```ts
  app.use('/api/dashboard', authMiddleware, dashboardRoutes);
  app.use('/api/reports', authMiddleware, reportsRoutes);
```

- [ ] **Step 5: Run test to verify it passes**

Run: `npm test --workspace=backend -- tests/reports-route.test.ts`
Expected: PASS (7 tests).

- [ ] **Step 6: Typecheck + full backend suite**

Run: `npm run typecheck && npm test --workspace=backend`
Expected: typecheck clean; all tests pass (no regressions).

- [ ] **Step 7: Commit**

```bash
git add backend/src/routes/reports.ts backend/src/app.ts backend/tests/reports-route.test.ts
git commit -m "feat(tax-export): GET /api/reports/export route + mount"
```

---

## Task 6: Frontend Reports page

**Files:**
- Modify: `frontend/src/views/ReportsView.vue` (replace placeholder)

> Reuses existing components: `WalletMultiSelect` (`wallets` + `v-model` of `string[] | null`, where `null` = all) and `DateRangePicker` (`v-model:from` / `v-model:to`, ISO `YYYY-MM-DD`). Wallet list comes from the `useWallets()` singleton composable (`wallets`, `fetchAll`). Auth token via `getToken()` from `@/api/client`, caveats fetch via `api.get`.

- [ ] **Step 1: Replace `ReportsView.vue` with the export form**

```vue
<script setup lang="ts">
import { ref, computed, watch, onMounted } from 'vue';
import { useWallets } from '@/composables/useWallets';
import { api, getToken } from '@/api/client';
import WalletMultiSelect from '@/components/common/WalletMultiSelect.vue';
import DateRangePicker from '@/components/common/DateRangePicker.vue';

interface Caveat { kind: string; message: string; txHash?: string }

const { wallets, fetchAll } = useWallets();

const format = ref<'koinly'>('koinly');
const periodMode = ref<'year' | 'range'>('year');
const year = ref<number>(new Date().getFullYear() - 1);
const from = ref('');
const to = ref('');
const walletIds = ref<string[] | null>(null); // null = all

const caveats = ref<Caveat[]>([]);
const caveatsOpen = ref(false);
const loading = ref(false);
const error = ref<string | null>(null);

const yearOptions = computed(() => {
  const now = new Date().getFullYear();
  return Array.from({ length: 8 }, (_, i) => now - i);
});

// Build the shared query string for both the caveats probe and the download.
function buildQuery(extra: Record<string, string> = {}): string {
  const p = new URLSearchParams({ format: format.value, ...extra });
  if (periodMode.value === 'year') {
    p.set('year', String(year.value));
  } else {
    if (from.value) p.set('from', from.value);
    if (to.value) p.set('to', to.value);
  }
  if (walletIds.value && walletIds.value.length > 0) p.set('walletIds', walletIds.value.join(','));
  return p.toString();
}

let probeTimer: ReturnType<typeof setTimeout> | null = null;
function scheduleCaveatProbe(): void {
  if (probeTimer) clearTimeout(probeTimer);
  probeTimer = setTimeout(refreshCaveats, 400);
}

async function refreshCaveats(): Promise<void> {
  try {
    const res = await api.get<{ caveats: Caveat[] }>(`/api/reports/export?${buildQuery({ caveats: '1' })}`);
    caveats.value = res.caveats;
  } catch {
    caveats.value = []; // a failing probe must never block download
  }
}

watch([format, periodMode, year, from, to, walletIds], scheduleCaveatProbe, { deep: true });

async function download(): Promise<void> {
  loading.value = true;
  error.value = null;
  try {
    const token = getToken();
    const res = await fetch(`/api/reports/export?${buildQuery()}`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error ?? `HTTP ${res.status}`);
    }
    const blob = await res.blob();
    const cd = res.headers.get('Content-Disposition') ?? '';
    const m = /filename="?([^"]+)"?/.exec(cd);
    const filename = m?.[1] ?? `chainbook-koinly-${year.value}.csv`;
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  } catch (err) {
    error.value = err instanceof Error ? err.message : 'Export failed';
  } finally {
    loading.value = false;
  }
}

onMounted(async () => {
  if (wallets.value.length === 0) await fetchAll();
  await refreshCaveats();
});
</script>

<template>
  <section class="view">
    <header class="bar">
      <div class="title-block">
        <h1>Reports</h1>
        <p class="subtitle">Export your ledger for tax tools. Koinly Universal CSV — also accepted by CoinTracker and TurboTax.</p>
      </div>
    </header>

    <div class="card">
      <label class="field">
        <span class="lbl">Format</span>
        <select v-model="format">
          <option value="koinly">Koinly Universal CSV</option>
        </select>
      </label>

      <div class="field">
        <span class="lbl">Period</span>
        <div class="period">
          <label class="radio">
            <input type="radio" value="year" v-model="periodMode" />
            <span>Tax year</span>
            <select v-model.number="year" :disabled="periodMode !== 'year'">
              <option v-for="y in yearOptions" :key="y" :value="y">{{ y }}</option>
            </select>
          </label>
          <label class="radio">
            <input type="radio" value="range" v-model="periodMode" />
            <span>Custom range</span>
          </label>
          <DateRangePicker
            v-if="periodMode === 'range'"
            v-model:from="from"
            v-model:to="to"
          />
        </div>
      </div>

      <label class="field">
        <span class="lbl">Wallets</span>
        <WalletMultiSelect :wallets="wallets" v-model="walletIds" />
      </label>

      <div v-if="caveats.length > 0" class="caveats">
        <button class="caveats-toggle" type="button" @click="caveatsOpen = !caveatsOpen">
          ⚠ {{ caveats.length }} caveat{{ caveats.length === 1 ? '' : 's' }} — {{ caveatsOpen ? 'hide' : 'show' }}
        </button>
        <ul v-if="caveatsOpen" class="caveats-list">
          <li v-for="(c, i) in caveats" :key="i">{{ c.message }}</li>
        </ul>
      </div>

      <p v-if="error" class="err">{{ error }}</p>

      <button class="download" type="button" :disabled="loading" @click="download">
        {{ loading ? 'Preparing…' : '↓ Download CSV' }}
      </button>
    </div>
  </section>
</template>

<style scoped>
.view { display: grid; gap: 18px; }
.bar { display: flex; justify-content: space-between; align-items: flex-start; }
.title-block h1 { margin: 0; font-size: 28px; font-weight: 500; letter-spacing: -0.01em; }
.subtitle { margin: 2px 0 0; font-size: 12px; color: var(--color-fg-muted); }

.card {
  width: min(560px, 100%);
  display: grid;
  gap: 18px;
  padding: 24px;
  background: var(--color-bg-elev);
  border: 1px solid var(--color-border);
  border-radius: 12px;
}
.field { display: grid; gap: 6px; }
.lbl { font-size: 12px; color: var(--color-fg-muted); }
.period { display: grid; gap: 10px; }
.radio { display: inline-flex; align-items: center; gap: 8px; font-size: 13px; }
.radio select { margin-left: 4px; }

.caveats { display: grid; gap: 8px; }
.caveats-toggle {
  justify-self: start;
  background: none; border: none; padding: 0; cursor: pointer;
  font-size: 12px; color: var(--color-warning, #9a6700);
}
.caveats-list { margin: 0; padding-left: 18px; font-size: 12px; color: var(--color-fg-muted); line-height: 1.5; }

.err { margin: 0; font-size: 12px; color: var(--color-danger, #b00020); }

.download {
  justify-self: start;
  height: var(--control-h);
  padding: 0 16px;
  border: 1px solid var(--color-border-strong);
  border-radius: 8px;
  background: var(--color-bg);
  cursor: pointer;
  font-size: 13px;
}
.download:disabled { opacity: 0.6; cursor: default; }
</style>
```

- [ ] **Step 2: Typecheck the frontend**

Run: `npm run typecheck`
Expected: no errors.

> If `useWallets()` does not expose `wallets`/`fetchAll` with these names, open `frontend/src/composables/useWallets.ts` and use the actual returned names. Do not change the composable.

- [ ] **Step 3: Manual smoke check (optional but recommended)**

Run `npm run dev`, log in, open `/reports`, pick a year, click Download. Confirm a `chainbook-koinly-*.csv` downloads and opens with the 12-column header. Confirm the caveats line appears when applicable.

- [ ] **Step 4: Commit**

```bash
git add frontend/src/views/ReportsView.vue
git commit -m "feat(reports): Koinly CSV export UI — year/range + wallets + caveats"
```

---

## Task 7: Docs

**Files:**
- Modify: `TASK_DONE.md` (prepend a paragraph)
- Modify: `docs/business-logic.md` (add a short "Tax export" section)

- [ ] **Step 1: Prepend a `TASK_DONE.md` entry**

Add this paragraph at the **top** of `TASK_DONE.md`:

```markdown
## Tax-export engine — Koinly Universal CSV (2026-05-31)

Pluggable report-engine under `backend/src/services/tax-export/`: format-neutral
`extract` (transfers → `TaxEvent[]` IR with per-signature netting, SOL+wSOL
collapse, and lossless multi-mint split) feeds a formatter registry; Koinly
Universal CSV is format #1. New `GET /api/reports/export?format=&year=&from=&to=&walletIds=`
streams the CSV (caveats surfaced via `X-Chainbook-Caveats` header + `?caveats=1`
JSON probe, never inline). `ReportsView` replaces its placeholder with a
year/range + wallet-select form. Net Worth uses stored `price_usd` + stablecoin
$1 pin, blank where unpriced (Koinly fills the gap). Spam/blocked/hidden rows
excluded; rent-overhead routed to the Fee column. Next formats (CoinTracker,
Form 8949) drop into `formats/` without touching extraction.
```

- [ ] **Step 2: Add a "Tax export" section to `docs/business-logic.md`**

Append this section at the end of `docs/business-logic.md`:

```markdown
## Tax export (Koinly Universal CSV)

Reports → Download produces a Koinly Universal CSV from the `transfers` ledger.

- **Collapse:** rows are grouped by `signature` and netted per mint (SOL+wSOL
  merged). One out + one in → a `trade`; in-only → `deposit`/`income`; out-only
  → `withdrawal`.
- **Multi-mint split:** when net movement spans >2 assets, the largest-USD
  out↔in pair becomes the `trade` and each leftover net leg becomes its own
  deposit/withdrawal row sharing the same TxHash (lossless).
- **Labels:** only tax-meaningful labels are set (`swap`, `reward`, `airdrop`);
  everything else is blank so Koinly applies its own deposit/withdrawal/transfer
  matching. Ambiguous cases (burn, stake taxability) are left blank by design.
- **Net Worth:** stored historical `price_usd`, stablecoins pinned to $1, blank
  where unpriced. Blank lets Koinly price it; we only override when confident.
- **Excluded:** `is_spam` / `is_blocked` / `visible=false`. Rent-overhead and
  `FEE` legs are kept but routed to the Fee column (real SOL movement).
- **Caveats** (unpriced legs, multi-asset splits, skipped rows, ambiguous
  symbols) are surfaced out-of-band (`X-Chainbook-Caveats` count header and the
  `?caveats=1` JSON probe), never as comment rows — Koinly's parser is strict.
```

- [ ] **Step 3: Commit**

```bash
git add TASK_DONE.md docs/business-logic.md
git commit -m "docs(tax-export): TASK_DONE entry + business-logic section"
```

---

## Self-Review

**Spec coverage:**
- Engine layering (extract → IR → registry → csv) → Tasks 1–4. ✓
- TaxEvent IR + netting + multi-mint split + SOL/wSOL collapse → Task 3. ✓
- Two-stage label mapping (sourceType→kind+tag neutral; kind+tag→Label in Koinly) → Tasks 2 + 4. ✓
- CSV spec (12 cols, UTC date, full precision, no BOM, CRLF, ordering) → Tasks 1 + 4. ✓
- Route (`year` ⊕ `from/to`, walletIds ownership, streaming, caveats header + `?caveats=1`, empty-period header-only) → Task 5. ✓
- Net Worth from stored price + stable pin, blank otherwise → Task 3 (`legUsd`). ✓
- Exclude spam/blocked/invisible; rent→fee → Task 3. ✓
- Frontend ReportsView (format + period + wallets + caveats preview + download) → Task 6. ✓
- Tests: pure extract/koinly/csv + route integration → Tasks 1–5. ✓

**Deviations from spec (intentional, low-risk):**
- Golden-fixture byte-compare (listed "optional" in the spec) is omitted; the
  koinly formatter test already asserts exact rows, covering the same regression
  surface. Add later if format churn warrants it.
- `interest` tag has no producing `sourceType` yet (like `staking_reward`); the
  Koinly mapping handles it for forward-compatibility. No task produces it — by
  design, not a gap.

**Type consistency:** `LedgerRow`, `TaxEvent`, `BuildResult`, `Formatter`,
`FormatterContext`, `tagForType`, `isFeeLeg`, `buildTaxEvents`, `extract`,
`getFormatter`, `FORMAT_IDS`, `toCsv` are referenced with identical
signatures across tasks. ✓

**Placeholder scan:** no TBD/TODO/"handle edge cases"; every code step shows full
code. ✓
