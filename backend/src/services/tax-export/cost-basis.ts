// In-memory FIFO realized-gains engine. Pure: NettedGroup[] -> RealizedLine[].
// Jurisdiction-neutral: term/box/steuerfrei derived later by formatters.
import { trimAmount } from './netting.js';
import type { NettedGroup, NetLeg } from './netting.js';
import type { RealizedLine, Caveat } from './events.js';
import type { LedgerRow } from './extract.js';

// Tax inventory drops spam/blocked (not real economic positions) but KEEPS
// visible=false (user-hidden rows are real movements; dropping them corrupts lots).
export function filterForInventory(rows: LedgerRow[]): LedgerRow[] {
  return rows.filter((r) => !r.isSpam && !r.isBlocked);
}

export type Scope = 'per-wallet' | 'per-person';
export type UntrackedOut = 'migrate' | 'dispose';
export type UntrackedIn = 'zero' | 'fmv';
export interface CostBasisOpts {
  scope: Scope;
  internalAddresses: Set<string>;
  untrackedOut: UntrackedOut;
  untrackedIn: UntrackedIn;
}
export interface CostBasisResult { disposals: RealizedLine[]; caveats: Caveat[] }

interface Lot { acquiredAt: Date; remaining: bigint; basisPerUnit: number; basisIsZero: boolean }
// FIFO queue with a head cursor: consuming the oldest lot advances `head`
// instead of Array.shift() (which is O(n) and made full consumption O(n^2) when
// many lots accumulate in one mint). Periodic compaction keeps the array from
// growing unboundedly. `live()` returns the not-yet-consumed lots.
interface LotQueue { lots: Lot[]; head: number }
type Inventory = Map<string, LotQueue>; // `${walletId} ${mint}` -> FIFO queue

const SOL_CANONICAL = 'So11111111111111111111111111111111111111111';

function key(walletId: string, mint: string): string { return `${walletId} ${mint}`; }

function getQueue(inv: Inventory, k: string): LotQueue {
  let q = inv.get(k);
  if (!q) { q = { lots: [], head: 0 }; inv.set(k, q); }
  return q;
}
function peek(q: LotQueue): Lot | undefined { return q.lots[q.head]; }
// Advance past a fully-consumed head lot; compact when half the array is dead.
function advance(q: LotQueue): void {
  q.head += 1;
  if (q.head > 32 && q.head * 2 >= q.lots.length) {
    q.lots = q.lots.slice(q.head);
    q.head = 0;
  }
}
function hasLots(q: LotQueue): boolean { return q.head < q.lots.length; }

function legSymbol(l: NetLeg): string { return l.symbol?.trim() || l.currency; }

export function computeDisposals(groups: NettedGroup[], opts: CostBasisOpts): CostBasisResult {
  const inv: Inventory = new Map();
  const disposals: RealizedLine[] = [];
  const caveats: Caveat[] = [];

  // Invariant: per-person scope MUST be fed perWallet=false netted groups
  // (walletId=null), where a same-signature self-transfer already nets to zero
  // before reaching the engine. The cross-wallet migration below is a per-wallet
  // mechanism (it keys on distinct walletIds). Pairing per-person scope with
  // perWallet=true netting would silently double-count internal moves as
  // disposals — fail loudly instead. The route (gains.ts) pairs them correctly.
  if (opts.scope === 'per-person' && groups.some((g) => g.walletId !== null)) {
    throw new Error('per-person scope requires perWallet=false netting (walletId must be null)');
  }

  // per-person pools all internal wallets under one inventory key (output
  // walletId=null); per-wallet keeps the real wallet id.
  const widFor = (g: NettedGroup): string => opts.scope === 'per-person' ? 'person' : (g.walletId ?? 'person');
  const lineWallet = (wid: string): string | null => opts.scope === 'per-person' ? null : wid;

  // Chronological. Same-ts ties broken by signature for determinism.
  const sorted = [...groups].sort((a, b) => a.ts.getTime() - b.ts.getTime() || a.signature.localeCompare(b.signature));

  const acquire = (walletId: string, leg: NetLeg, ts: Date, feeUsd: number, sig: string): void => {
    const units = leg.amountRaw;
    if (units === 0n) return;
    const q = getQueue(inv, key(walletId, leg.mint));
    let basisTotal: number; let zero = false;
    if (leg.usd === null) { basisTotal = 0; zero = true; }
    else basisTotal = leg.usd + feeUsd;
    q.lots.push({ acquiredAt: ts, remaining: units, basisPerUnit: basisTotal / Number(units), basisIsZero: zero });
    // Resolvable = a real acquisition we simply lack a USD price for → a
    // DefiLlama backfill fixes the basis. (lot_underflow / migrated_* are NOT
    // price problems and stay non-resolvable.)
    if (zero) caveats.push({ kind: 'zero_basis', message: `No USD price for ${legSymbol(leg)} acquisition; basis set to $0.`, txHash: sig, mint: leg.mint, symbol: legSymbol(leg), amount: trimAmount(leg.amount, leg.decimals), date: ts.toISOString(), resolvable: !!leg.symbol?.trim() });
  };

  const dispose = (walletId: string, leg: NetLeg, ts: Date, sig: string, feeUsd: number): void => {
    if (leg.usd === null) {
      caveats.push({ kind: 'missing_proceeds', message: `No USD price for ${legSymbol(leg)} disposal; row omitted.`, txHash: sig, mint: leg.mint, symbol: legSymbol(leg), amount: trimAmount(leg.amount, leg.decimals), date: ts.toISOString(), resolvable: !!leg.symbol?.trim() });
      return;
    }
    let remaining = leg.amountRaw;
    const totalUnits = leg.amountRaw;
    const proceedsTotal = Math.max(0, leg.usd - feeUsd); // gas reduces proceeds
    // When gas meets/exceeds the disposal's gross proceeds, proceeds floor at 0
    // while full basis is still relieved → the line shows a loss equal to basis.
    // That's a real (gas-driven) loss under this convention, but silent — and
    // feeToUsd derives the SOL price from a group leg that may be mispriced.
    // Surface it so the user reviews the fee's USD rather than trusting a
    // fabricated-looking loss. (TAX-002)
    if (feeUsd > 0 && feeUsd >= leg.usd) {
      caveats.push({
        kind: 'fee_exceeds_proceeds',
        message: `Gas on this ${legSymbol(leg)} disposal ($${round2(feeUsd)}) meets or exceeds its proceeds ($${round2(leg.usd)}); proceeds floored at $0 and the line shows a gas-driven loss — verify the fee's USD value.`,
        txHash: sig, mint: leg.mint, symbol: legSymbol(leg),
        amount: trimAmount(leg.amount, leg.decimals), date: ts.toISOString(),
      });
    }
    const q = getQueue(inv, key(walletId, leg.mint));
    const emit = (units: bigint, acquiredAt: Date, basisPerUnit: number, basisZero: boolean): void => {
      const frac = Number(units) / Number(totalUnits);
      const proceeds = proceedsTotal * frac;
      const basis = basisPerUnit * Number(units);
      // RealizedLine is jurisdiction-neutral — NO term/box here (formatters derive them).
      disposals.push({
        walletId: lineWallet(walletId), mint: leg.mint, symbol: legSymbol(leg), unitsRaw: units, decimals: leg.decimals,
        acquiredAt, disposedAt: ts, proceedsUsd: round2(proceeds), basisUsd: round2(basis),
        gainUsd: round2(proceeds - basis), txHash: sig, basisIsZero: basisZero,
      });
    };
    while (remaining > 0n && hasLots(q)) {
      const lot = peek(q)!;
      const take = lot.remaining <= remaining ? lot.remaining : remaining;
      emit(take, lot.acquiredAt, lot.basisPerUnit, lot.basisIsZero);
      lot.remaining -= take; remaining -= take;
      if (lot.remaining === 0n) advance(q);
    }
    if (remaining > 0n) {
      // Lot underflow: history capped. $0 basis on the shortfall.
      emit(remaining, ts, 0, true);
      caveats.push({ kind: 'lot_underflow', message: `Disposed more ${legSymbol(leg)} than acquisition history shows; basis $0 on the remainder.`, txHash: sig, mint: leg.mint, symbol: legSymbol(leg), amount: trimAmount(leg.amount, leg.decimals), date: ts.toISOString() });
    }
  };

  // Index chronological groups by signature, preserving order.
  const bySig = new Map<string, NettedGroup[]>();
  for (const g of sorted) { const a = bySig.get(g.signature) ?? []; a.push(g); bySig.set(g.signature, a); }

  const migrate = (from: string, to: string, mint: string, units: bigint, ts: Date): void => {
    const src = getQueue(inv, key(from, mint));
    const dst = getQueue(inv, key(to, mint));
    let need = units;
    while (need > 0n && hasLots(src)) {
      const lot = peek(src)!;
      const take = lot.remaining <= need ? lot.remaining : need;
      dst.lots.push({ acquiredAt: lot.acquiredAt, remaining: take, basisPerUnit: lot.basisPerUnit, basisIsZero: lot.basisIsZero });
      lot.remaining -= take; need -= take;
      if (lot.remaining === 0n) advance(src);
    }
    if (need > 0n) { // source lot unknown (capped history) — migrate with $0 basis
      dst.lots.push({ acquiredAt: ts, remaining: need, basisPerUnit: 0, basisIsZero: true });
    }
  };

  for (const sigGroups of bySig.values()) {
    const ts = sigGroups[0]!.ts;
    // 1. Cross-wallet self-transfer match: out(A) + in(B) same mint & raw amount.
    // Relies on netting emitting at most ONE leg per mint per group, so the
    // reference re-lookup (x.l === l) in step 2 is unambiguous. Only exact-amount
    // transfers are recognized; a fee-skimmed transfer (in < out) degrades to a
    // normal dispose+acquire.
    const outs = sigGroups.flatMap((g) => g.netOut.map((l) => ({ wid: widFor(g), l })));
    const ins = sigGroups.flatMap((g) => g.netIn.map((l) => ({ wid: widFor(g), l })));
    const consumedOut = new Set<number>(); const consumedIn = new Set<number>();
    outs.forEach((o, oi) => {
      const mi = ins.findIndex((x, ii) => !consumedIn.has(ii) && x.wid !== o.wid && x.l.mint === o.l.mint && x.l.amountRaw === o.l.amountRaw);
      if (mi >= 0) { migrate(o.wid, ins[mi]!.wid, o.l.mint, o.l.amountRaw, ts); consumedOut.add(oi); consumedIn.add(mi); }
    });
    // 2. Remaining legs: disposal then acquire, honoring untracked toggles.
    sigGroups.forEach((g) => {
      const wid = widFor(g);
      // Gas is ONE cost per tx: charge it once to the first real disposal;
      // if the tx disposes nothing, fall through to the first real acquire.
      // Never per-leg, never both sides (matches the B2 fee policy).
      let feeLeft = feeToUsd(g);
      const cpInternal = opts.internalAddresses.has(g.counterpartyAddr);
      g.netOut.forEach((l) => {
        const idx = outs.findIndex((x) => x.wid === wid && x.l === l);
        if (consumedOut.has(idx)) return;
        if (cpInternal && opts.untrackedOut === 'migrate') {
          // Lot leaves inventory, no realized gain.
          migrateOut(inv, wid, l, caveats, ts);
          return;
        }
        dispose(wid, l, g.ts, g.signature, feeLeft);
        feeLeft = 0;
      });
      g.netIn.forEach((l) => {
        const idx = ins.findIndex((x) => x.wid === wid && x.l === l);
        if (consumedIn.has(idx)) return;
        if (cpInternal && opts.untrackedIn === 'zero') {
          acquireZero(inv, wid, l, caveats, g.ts, g.signature);
          return;
        }
        // fmv / external acquire: capitalize leftover gas only if no disposal took it.
        acquire(wid, l, g.ts, feeLeft, g.signature);
        feeLeft = 0;
      });
    });
  }

  return { disposals, caveats };
}

function feeToUsd(g: NettedGroup): number {
  // SOL fee, pinned via SOL price embedded in the group's legs when present.
  if (!g.fee) return 0;
  const solLeg = [...g.netOut, ...g.netIn].find((l) => l.mint === SOL_CANONICAL && l.usd !== null && l.amount > 0);
  if (!solLeg || solLeg.usd === null) return 0;
  const pricePerSol = solLeg.usd / solLeg.amount;
  return Number(g.fee.amount) * pricePerSol;
}

function migrateOut(inv: Inventory, wid: string, leg: NetLeg, caveats: Caveat[], ts: Date): void {
  const q = getQueue(inv, key(wid, leg.mint));
  let need = leg.amountRaw;
  while (need > 0n && hasLots(q)) {
    const lot = peek(q)!; const take = lot.remaining <= need ? lot.remaining : need;
    lot.remaining -= take; need -= take; if (lot.remaining === 0n) advance(q);
  }
  caveats.push({ kind: 'migrated_out', message: `Transfer to an internal (untracked) address; lot removed without a taxable disposal.`, mint: leg.mint, symbol: leg.symbol?.trim() || leg.currency, date: ts.toISOString() });
}
function acquireZero(inv: Inventory, wid: string, leg: NetLeg, caveats: Caveat[], ts: Date, sig: string): void {
  const q = getQueue(inv, key(wid, leg.mint));
  q.lots.push({ acquiredAt: ts, remaining: leg.amountRaw, basisPerUnit: 0, basisIsZero: true });
  caveats.push({ kind: 'migrated_in_no_basis', message: `Received from an internal (untracked) address; basis unknown, set to $0.`, txHash: sig, mint: leg.mint, symbol: leg.symbol?.trim() || leg.currency, amount: trimAmount(leg.amount, leg.decimals), date: ts.toISOString() });
}

function round2(n: number): number { return Math.round(n * 100) / 100; }
