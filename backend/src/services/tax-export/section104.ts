// In-memory HMRC Section 104 pooling engine (UK). Pure: NettedGroup[] -> RealizedLine[].
// Always per-person: one averaged pool per mint across all internal wallets.
// Matching order per disposal: same-day -> 30-day (bed & breakfast) -> pool.
import { trimAmount } from './netting.js';
import type { NettedGroup, NetLeg } from './netting.js';
import type { RealizedLine, Caveat, MatchRule } from './events.js';
import type { CostBasisOpts, CostBasisResult } from './cost-basis.js';
import { heldDays } from './jurisdictions/holding-period.js';

const SOL_CANONICAL = 'So11111111111111111111111111111111111111111';

function round2(n: number): number { return Math.round(n * 100) / 100; }
function legSymbol(l: NetLeg): string { return l.symbol?.trim() || l.currency; }
function dayKey(d: Date): string { return d.toISOString().slice(0, 10); }
function sameDayKey(mint: string, ts: Date): string { return `${mint}|${dayKey(ts)}`; }

// SOL fee in USD — copied policy from cost-basis.feeToUsd (gas charged once/tx).
function feeToUsd(g: NettedGroup): number {
  if (!g.fee) return 0;
  const solLeg = [...g.netOut, ...g.netIn].find((l) => l.mint === SOL_CANONICAL && l.usd !== null && l.amount > 0);
  if (!solLeg || solLeg.usd === null) return 0;
  return Number(g.fee.amount) * (solLeg.usd / solLeg.amount);
}

interface Pool { units: bigint; costUsd: number }

export function computeSection104Disposals(groups: NettedGroup[], opts: CostBasisOpts): CostBasisResult {
  // UK is per-person only; per-person scope requires perWallet=false netting
  // (walletId=null), same invariant as the FIFO engine.
  if (opts.scope !== 'per-person') {
    throw new Error('Section 104 is per-person only');
  }
  if (groups.some((g) => g.walletId !== null)) {
    throw new Error('per-person scope requires perWallet=false netting (walletId must be null)');
  }

  const pools = new Map<string, Pool>();
  const disposals: RealizedLine[] = [];
  const caveats: Caveat[] = [];

  // Chronological; ties broken by signature for determinism (matches FIFO engine).
  const sorted = [...groups].sort((a, b) => a.ts.getTime() - b.ts.getTime() || a.signature.localeCompare(b.signature));

  const getPool = (mint: string): Pool => {
    let p = pools.get(mint);
    if (!p) { p = { units: 0n, costUsd: 0 }; pools.set(mint, p); }
    return p;
  };

  // A same-day/30-day match consuming an acq that's already pooled must remove
  // those units from the pool at the EXACT cost they were added with (tracked in
  // acq.pooledCost), so the running pool stays consistent. Recomputing from
  // acq.usd would be wrong when the pool received a different basis than FMV:
  //   - internal-in under untrackedIn:'zero' adds $0 (acq.usd is non-null) → a
  //     FMV unwind would drive the pool NEGATIVE (phantom gain / negative basis);
  //   - capitalized gas adds (usd + feeLeft) → a FMV unwind would strand the gas.
  // Removing acq.pooledCost proportionally reverses exactly what was added (zero
  // stays zero, gas is included). A defensive clamp guarantees the pool can never
  // go negative even if the acq was drained elsewhere first (e.g. migrate-out,
  // which empties the pool without decrementing acq.pooled — see that block).
  const unwindFromPool = (acq: IndexedAcq, take: bigint): void => {
    if (acq.pooled === 0n) return;
    const pool = getPool(acq.mint);
    // Cap units at what the pool actually still holds (migrate-out may have
    // drained units this acq still "thinks" it owns).
    let out = acq.pooled <= take ? acq.pooled : take;
    if (out > pool.units) out = pool.units;
    if (out <= 0n) { acq.pooled = 0n; acq.pooledCost = 0; return; }
    // acq.pooled > 0 here — the early return above guarantees it.
    const costOut = acq.pooledCost * (Number(out) / Number(acq.pooled));
    pool.units -= out;
    pool.costUsd = Math.max(0, pool.costUsd - costOut); // never negative
    acq.pooled -= out;
    acq.pooledCost = Math.max(0, acq.pooledCost - costOut);
  };

  // One acquisition object, referenced from three structures so same-day /
  // 30-day matching draws down `remaining` before the pool-add step reads it.
  // `rawUnits` is the fixed original (per-unit cost denominator); `remaining` is drawn down.
  // `pooled` tracks how many of this acq's units are currently sitting in the
  // pool: a same-day acquisition is processed (and pool-added) BEFORE a later
  // same-day disposal consumes it, so the match must unwind those units back out
  // of the pool (reversing the EXACT cost added, tracked in `pooledCost`, so the
  // pool stays consistent). 30-day rebuys are processed after the disposal that
  // matches them, so `pooled` is 0 there — handled generally anyway.
  // `pooledCost` is the ACTUAL USD cost the pool received for this acq's still-
  // pooled units (incl. the $0-zero-policy and capitalized-gas cases) — unwind
  // reverses it proportionally instead of recomputing per-unit from acq.usd.
  // `basisTotal` is the policy-resolved cost basis of the FULL acquisition
  // (rawUnits), excluding per-tx gas: FMV when tracked, $0 under untrackedIn:'zero'
  // or when no USD price. It is the single source of truth for both the
  // same-day/30-day disposal basis AND the pool-add, so they never diverge — a
  // zero-policy acq matched same-day reports $0 basis, not phantom FMV.
  interface IndexedAcq { mint: string; ts: Date; usd: number | null; remaining: bigint; rawUnits: bigint; pooled: bigint; pooledCost: number; basisTotal: number }
  const sameDayIndex = new Map<string, IndexedAcq[]>();      // (mint|YYYY-MM-DD) -> acqs that day
  const acqRegistry: IndexedAcq[] = [];                       // chronological — 30-day forward scan
  const acqBySigMint = new Map<string, IndexedAcq>();         // (signature|mint) -> acq, for pool-add
  for (const g of sorted) {
    const cpInternal = opts.internalAddresses.has(g.counterpartyAddr);
    for (const leg of g.netIn) {
      if (leg.amountRaw === 0n) continue;
      // Resolve the cost-basis policy ONCE, here, so same-day/30-day matching and
      // the pool-add agree (gas is added at pool-add time, see basisAdded below).
      const zeroPolicy = (cpInternal && opts.untrackedIn === 'zero') || leg.usd === null;
      const basisTotal = zeroPolicy ? 0 : leg.usd!;
      const acq: IndexedAcq = { mint: leg.mint, ts: g.ts, usd: leg.usd, remaining: leg.amountRaw, rawUnits: leg.amountRaw, pooled: 0n, pooledCost: 0, basisTotal };
      acqRegistry.push(acq);
      acqBySigMint.set(`${g.signature}|${leg.mint}`, acq);
      const k = sameDayKey(leg.mint, g.ts);
      const arr = sameDayIndex.get(k) ?? [];
      arr.push(acq);
      sameDayIndex.set(k, arr);
    }
  }

  const emit = (
    leg: NetLeg, ts: Date, sig: string, units: bigint, totalUnits: bigint,
    proceedsTotal: number, basis: number, basisZero: boolean, rule: MatchRule,
  ): void => {
    const frac = Number(units) / Number(totalUnits);
    const proceeds = proceedsTotal * frac;
    disposals.push({
      walletId: null, mint: leg.mint, symbol: legSymbol(leg), unitsRaw: units, decimals: leg.decimals,
      acquiredAt: ts, disposedAt: ts, proceedsUsd: round2(proceeds), basisUsd: round2(basis),
      gainUsd: round2(proceeds - basis), txHash: sig, basisIsZero: basisZero, matchRule: rule,
    });
  };

  for (const g of sorted) {
    let feeLeft = feeToUsd(g);
    const cpInternal = opts.internalAddresses.has(g.counterpartyAddr);
    // Disposals first (so gas attaches to a disposal when present), then acquisitions.
    for (const leg of g.netOut) {
      if (leg.usd === null) {
        caveats.push({ kind: 'missing_proceeds', message: `No USD price for ${legSymbol(leg)} disposal; row omitted.`, txHash: g.signature, mint: leg.mint, symbol: legSymbol(leg), amount: trimAmount(leg.amount, leg.decimals), date: g.ts.toISOString(), resolvable: !!leg.symbol?.trim() });
        continue;
      }
      if (cpInternal && opts.untrackedOut === 'migrate') {
        // Transfer to an internal (untracked) address: lot leaves the pool with
        // no realized disposal. Draw the units out of the pool at pool basis.
        // NOTE: this drains the aggregate pool without decrementing any acq's
        // `pooled`/`pooledCost`. A later same-day/30-day match of a lot that was
        // already migrated out would over-count its pooled units — but the
        // defensive clamp in unwindFromPool caps removal at the pool's actual
        // balance, so the pool can never go negative and no negative basis can
        // result. Residual: in that narrow window the unwound basis may differ
        // from the migrated lot's exact cost (sub-dollar, bounded, never < 0).
        const pool = getPool(leg.mint);
        const drop = pool.units <= leg.amountRaw ? pool.units : leg.amountRaw;
        const basisDrop = pool.units > 0n ? pool.costUsd * (Number(drop) / Number(pool.units)) : 0;
        pool.units -= drop; pool.costUsd = Math.max(0, pool.costUsd - basisDrop);
        caveats.push({ kind: 'migrated_out', message: `Transfer to an internal (untracked) address; lot removed without a taxable disposal.`, mint: leg.mint, symbol: legSymbol(leg), date: g.ts.toISOString() });
        continue;
      }
      const totalUnits = leg.amountRaw;
      const proceedsTotal = Math.max(0, leg.usd - feeLeft);
      feeLeft = 0;
      let remaining = totalUnits;
      // 1. Same-day rule: match against acquisitions of this mint on the same
      // UTC day (before or after the disposal). Consume their units so they
      // never reach the pool. acquiredAt = disposal date (same-period).
      const sameDay = sameDayIndex.get(sameDayKey(leg.mint, g.ts)) ?? [];
      for (const acq of sameDay) {
        if (remaining === 0n) break;
        if (acq.remaining === 0n || acq.usd === null) continue;
        const take = acq.remaining <= remaining ? acq.remaining : remaining;
        // Basis from the acq's POLICY-resolved cost (basisTotal), not raw FMV —
        // an internal-zero acq has usd!=null but basisTotal=0, so its basis is $0.
        const basis = (acq.basisTotal / Number(acq.rawUnits)) * Number(take);
        // basisIsZero reflects the POLICY (zero-cost acq), not a computed $0 — a
        // legitimately-priced acq whose FMV rounds to 0 is not a zero-basis lot.
        emit(leg, g.ts, g.signature, take, totalUnits, proceedsTotal, basis, acq.basisTotal === 0, 'same-day');
        unwindFromPool(acq, take); // earlier-same-day buy may already be pooled
        acq.remaining -= take; remaining -= take;
      }
      // 2. 30-day rule (bed & breakfast): match the remainder against
      // acquisitions of this mint in (disposalDate, +30d], oldest-first.
      // Consume their units so they don't enter the pool. acquiredAt = disposal date.
      if (remaining > 0n) {
        // O(disposals × acquisitions) — fine at personal-wallet scale (bounded by
        // SYNC_MAX_PAGES); early break once `remaining` hits 0.
        for (const acq of acqRegistry) {
          if (remaining === 0n) break;
          if (acq.mint !== leg.mint || acq.remaining === 0n || acq.usd === null) continue;
          // HMRC counts CALENDAR days: the rebuy must fall in the 30 days after
          // the disposal day. Use UTC-day granularity (like the same-day rule) —
          // raw ms mis-buckets a rebuy near the boundary by up to ~24h depending
          // on time-of-day. (TAX-003)
          const dayGap = heldDays(g.ts, acq.ts);
          if (dayGap <= 0 || dayGap > 30) continue; // (0, 30] calendar days
          const take = acq.remaining <= remaining ? acq.remaining : remaining;
          const basis = (acq.basisTotal / Number(acq.rawUnits)) * Number(take);
          emit(leg, g.ts, g.signature, take, totalUnits, proceedsTotal, basis, acq.basisTotal === 0, '30-day');
          unwindFromPool(acq, take); // defensive: a 30-day rebuy is normally not yet pooled
          acq.remaining -= take; remaining -= take;
        }
      }
      // Pool: draw the remainder from the averaged pool.
      const pool = getPool(leg.mint);
      if (remaining > 0n && pool.units > 0n) {
        const take = pool.units <= remaining ? pool.units : remaining;
        const basis = pool.costUsd * (Number(take) / Number(pool.units));
        emit(leg, g.ts, g.signature, take, totalUnits, proceedsTotal, basis, false, 'section-104');
        pool.units -= take; pool.costUsd -= basis; remaining -= take;
      }
      if (remaining > 0n) {
        // Pool underflow: history capped or oversold. $0 basis on the shortfall.
        emit(leg, g.ts, g.signature, remaining, totalUnits, proceedsTotal, 0, true, 'section-104');
        caveats.push({ kind: 'lot_underflow', message: `Disposed more ${legSymbol(leg)} than acquisition history shows; basis $0 on the remainder.`, txHash: g.signature, mint: leg.mint, symbol: legSymbol(leg), amount: trimAmount(leg.amount, leg.decimals), date: g.ts.toISOString() });
      }
    }
    for (const leg of g.netIn) {
      const units = leg.amountRaw;
      if (units === 0n) continue;
      const acq = acqBySigMint.get(`${g.signature}|${leg.mint}`)!;
      const add = acq.remaining; // units NOT consumed by same-day / 30-day matching
      if (add === 0n) continue;  // fully consumed earlier — nothing to pool
      const pool = getPool(leg.mint);
      // Pooled cost = the acq's policy-resolved basis (basisTotal, computed at
      // registration: $0 for zero-policy/no-price, FMV otherwise) scaled to the
      // pooled portion, plus per-tx gas. Same source as same-day/30-day basis, so
      // unwindFromPool reverses EXACTLY what was added.
      let basisAdded = (acq.basisTotal / Number(acq.rawUnits)) * Number(add);
      if (cpInternal && opts.untrackedIn === 'zero') {
        caveats.push({ kind: 'migrated_in_no_basis', message: `Received from an internal (untracked) address; basis unknown, set to $0.`, txHash: g.signature, mint: leg.mint, symbol: legSymbol(leg), amount: trimAmount(leg.amount, leg.decimals), date: g.ts.toISOString() });
      } else if (leg.usd === null) {
        caveats.push({ kind: 'zero_basis', message: `No USD price for ${legSymbol(leg)} acquisition; basis set to $0.`, txHash: g.signature, mint: leg.mint, symbol: legSymbol(leg), amount: trimAmount(leg.amount, leg.decimals), date: g.ts.toISOString(), resolvable: !!leg.symbol?.trim() });
      } else {
        // fmv / external acquire (incl. cpInternal + untrackedIn='fmv'): capitalize gas.
        basisAdded += feeLeft; feeLeft = 0;
      }
      pool.units += add; pool.costUsd += basisAdded;
      acq.pooled += add;             // track for same-day/30-day unwind of an earlier-same-day buy
      acq.pooledCost += basisAdded;  // EXACT cost the pool received (zero/gas included) — unwind reverses this
    }
  }

  return { disposals, caveats };
}
