// Gains pipeline orchestration: load FULL internal-wallet history (period/wallet
// filters do NOT apply to inventory — a lot in X may have migrated from Y), run
// the FIFO engine, then filter the resulting disposals to the report scope.
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { getDb } from '../../db/db.js';
import { transfers, wallets, contacts, contactAddresses } from '../../db/schema.js';
import { nettedGroups } from './netting.js';
import { computeDisposals, filterForInventory, type CostBasisOpts, type Scope } from './cost-basis.js';
import { computeSection104Disposals } from './section104.js';
import { excludeUnreconciledValidatorRows } from './unreconciled.js';
import { withUserLock, yieldToEventLoop } from '../../lib/user-lock.js';
import type { LedgerRow } from './extract.js';
import type { RealizedLine, Caveat } from './events.js';

export interface GainsScope { walletIds?: string[]; from?: Date; to?: Date }

type Toggles = Pick<CostBasisOpts, 'untrackedOut' | 'untrackedIn'>;

// The expensive part (full-history load + netting + FIFO) is cached per
// (user, scope, toggles) — NOT per period/wallet, since those are cheap
// post-hoc filters. The probe endpoint (caveats=1) and CSV export hit this
// repeatedly with identical inputs while a "Pull all" runs; recomputing the
// whole FIFO each time starved the single-process event loop.
interface CachedGains { token: string; result: { disposals: RealizedLine[]; caveats: Caveat[] }; ts: number }
const gainsCache = new Map<string, CachedGains>();
const GAINS_TTL_MS = 60_000; // backstop in case the token misses a mutation path
type Matcher = 'fifo' | 'section104';
const cacheKey = (userId: string, scope: Scope, matcher: Matcher, t: Toggles) =>
  `${userId}|${scope}|${matcher}|${t.untrackedOut}|${t.untrackedIn}`;

// Cheap invalidation token over the inputs that change a gains result: row
// count (inserts), priced-row count (price backfill flips NULL→value), and
// spam/blocked count (recompute flips, which filterForInventory drops), plus
// the latest insert time. One aggregate query, far cheaper than the FIFO.
async function gainsToken(userId: string, walletIds: string[]): Promise<string> {
  const db = getDb();
  const [row] = await db
    .select({
      n: sql<number>`count(*)::int`,
      priced: sql<number>`count(${transfers.priceUsd})::int`,
      // Sum of prices catches a value CHANGE that leaves the priced-count fixed —
      // re-pricing an already-priced row or a stablecoin re-pin (NULL count
      // unchanged) would otherwise serve stale gains until the TTL. (TAX-007)
      priceSum: sql<string>`COALESCE(SUM((${transfers.priceUsd})::numeric), 0)::text`,
      hidden: sql<number>`count(*) FILTER (WHERE ${transfers.isSpam} OR ${transfers.isBlocked})::int`,
      maxSynced: sql<string>`COALESCE(MAX(${transfers.syncedAt})::text, '')`,
    })
    .from(transfers)
    .where(and(eq(transfers.userId, userId), inArray(transfers.walletId, walletIds)));
  // Internal-contact state feeds migrate-vs-dispose classification, so a toggle
  // must invalidate too. count(internal) + max(updated_at) catches both a flip
  // and any contact edit. (TAX-007)
  const [c] = await db
    .select({
      internalN: sql<number>`count(*) FILTER (WHERE ${contacts.internal})::int`,
      maxUpdated: sql<string>`COALESCE(MAX(${contacts.updatedAt})::text, '')`,
    })
    .from(contacts)
    .where(eq(contacts.userId, userId));
  return [
    row?.n ?? 0, row?.priced ?? 0, row?.priceSum ?? '0', row?.hidden ?? 0, row?.maxSynced ?? '',
    c?.internalN ?? 0, c?.maxUpdated ?? '',
  ].join('|');
}

/** Clear the gains cache (tests / explicit invalidation). */
export function _resetGainsCacheForTests(): void {
  gainsCache.clear();
}

// Caveats are produced over the FULL history (cost basis needs every lot), but
// the UI shows them for the SELECTED period — otherwise a 2020 missing-price
// row surfaces in a 2025 report. Filter by each caveat's own event date,
// matching the disposal window. A caveat with no date (e.g. ambiguous_symbol)
// can't be placed in time, so it's kept rather than silently dropped.
export function filterCaveatsByPeriod(caveats: Caveat[], report: Pick<GainsScope, 'from' | 'to'>): Caveat[] {
  if (!report.from && !report.to) return caveats;
  return caveats.filter((c) => {
    if (!c.date) return true;
    const t = new Date(c.date);
    return (!report.from || t >= report.from) && (!report.to || t < report.to);
  });
}

// per-person lines have walletId=null (pooled) — the wallet filter is N/A there
// and is ignored; per-wallet lines are filtered by the requested wallet ids.
export function filterDisposals(lines: RealizedLine[], scope: Scope, report: GainsScope): RealizedLine[] {
  const wallet = scope === 'per-wallet' && report.walletIds && report.walletIds.length > 0
    ? new Set(report.walletIds) : null;
  return lines.filter((d) =>
    (!wallet || (d.walletId !== null && wallet.has(d.walletId)))
    && (!report.from || d.disposedAt >= report.from)
    && (!report.to || d.disposedAt < report.to));
}

export async function runGains(
  userId: string,
  scope: Scope,
  matcher: Matcher,
  report: GainsScope,
  toggles: Toggles,
): Promise<{ disposals: RealizedLine[]; caveats: Caveat[] }> {
  const full = await computeGainsCached(userId, scope, matcher, toggles);
  // Period/wallet filters are cheap and request-specific — applied on top of
  // the cached full-history result.
  return {
    disposals: filterDisposals(full.disposals, scope, report),
    caveats: filterCaveatsByPeriod(full.caveats, report),
  };
}

// Cached full-history compute. Returns UNFILTERED disposals + caveats.
// Serialised per user: a burst of identical uncached requests (the probe +
// CSV export + a "Pull all" all hitting this) would otherwise each run the
// whole FIFO and starve the single-process event loop. Under the lock, the
// first request computes + caches and the rest hit the warm cache for free.
function computeGainsCached(
  userId: string,
  scope: Scope,
  matcher: Matcher,
  toggles: Toggles,
): Promise<{ disposals: RealizedLine[]; caveats: Caveat[] }> {
  return withUserLock(userId, async () => {
    const db = getDb();
    // Internal wallets only — non-internal (watched) wallets are out of tax scope.
    const internalWallets = await db
      .select({ id: wallets.id })
      .from(wallets)
      .where(and(eq(wallets.userId, userId), eq(wallets.internal, true)));
    const internalWalletIds = internalWallets.map((w) => w.id);
    if (internalWalletIds.length === 0) return { disposals: [], caveats: [] };

    const key = cacheKey(userId, scope, matcher, toggles);
    const token = await gainsToken(userId, internalWalletIds);
    const hit = gainsCache.get(key);
    if (hit && hit.token === token && Date.now() - hit.ts < GAINS_TTL_MS) {
      return hit.result;
    }

    const result = await computeGainsUncached(userId, scope, matcher, toggles, internalWalletIds);
    gainsCache.set(key, { token, result, ts: Date.now() });
    return result;
  });
}

async function computeGainsUncached(
  userId: string,
  scope: Scope,
  matcher: Matcher,
  toggles: Toggles,
  internalWalletIds: string[],
): Promise<{ disposals: RealizedLine[]; caveats: Caveat[] }> {
  const db = getDb();
  // Full history of the internal wallets (the period/wallet *report* filters
  // must NOT narrow inventory, but the internal-vs-watched split safely can).
  const rows = await db
    .select()
    .from(transfers)
    .where(and(eq(transfers.userId, userId), inArray(transfers.walletId, internalWalletIds)))
    .orderBy(asc(transfers.blockTime), asc(transfers.signature), asc(transfers.id));

  const ledger: LedgerRow[] = rows
    .map((r) => ({
      signature: r.signature,
      blockTime: r.blockTime instanceof Date ? r.blockTime : new Date(r.blockTime as unknown as string),
      direction: r.direction === 'out' ? 'out' : 'in',
      fromAddress: r.fromAddress, toAddress: r.toAddress, mint: r.mint, symbol: r.symbol,
      amount: r.amount, amountRaw: r.amountRaw, priceUsd: r.priceUsd, decimals: r.decimals,
      type: r.type, isSpam: r.isSpam, isBlocked: r.isBlocked, visible: r.visible,
      isRentOverhead: r.isRentOverhead, walletId: r.walletId,
    }));

  // Internal-flagged contact addresses (untracked self-transfer endpoints).
  const internalAddresses = new Set<string>();
  const flagged = await db
    .select({ address: contacts.address })
    .from(contacts)
    .where(and(eq(contacts.userId, userId), eq(contacts.internal, true)));
  for (const c of flagged) internalAddresses.add(c.address);
  if (flagged.length > 0) {
    const extra = await db
      .select({ address: contactAddresses.address })
      .from(contactAddresses)
      .innerJoin(contacts, eq(contacts.id, contactAddresses.contactId))
      .where(and(eq(contacts.userId, userId), eq(contacts.internal, true)));
    for (const e of extra) internalAddresses.add(e.address);
  }

  // Yield before the synchronous netting + FIFO so other requests' microtasks
  // (and the libuv I/O of concurrent users) interleave instead of being blocked
  // for the whole compute. The FIFO is O(n) since Wave 6.1, so one pass is far
  // cheaper than before, but a large ledger is still a multi-ms synchronous run.
  await yieldToEventLoop();

  // Inventory netting follows the scope: per-wallet keeps wallets separate (so
  // cross-wallet self-transfers migrate); per-person pools (self-transfers net
  // to zero automatically). Section 104 is always per-person (pooled), so even
  // a per-wallet scope nets pooled for it — only FIFO honours per-wallet.
  const perWallet = matcher === 'fifo' && scope === 'per-wallet';
  const unreconciled = excludeUnreconciledValidatorRows(filterForInventory(ledger));
  const groups = nettedGroups(unreconciled.kept, { perWallet });
  // Return the FULL unfiltered result — runGains applies the cheap
  // period/wallet filters per request on top of this cached value.
  const result = matcher === 'section104'
    ? computeSection104Disposals(groups, { scope, internalAddresses, ...toggles })
    : computeDisposals(groups, { scope, internalAddresses, ...toggles });
  return { ...result, caveats: [...result.caveats, ...unreconciled.caveats] };
}
