// Shared per-signature netting core. Both the Koinly event builder and the
// cost-basis engine consume this — one netting implementation, two readers.
import { USD_STABLE_MINTS } from '../../adapters/prices.js';
import { isFeeLeg } from './events.js';
import type { LedgerRow } from './extract.js';

const SOL_MINTS = new Set<string>([
  'So11111111111111111111111111111111111111111',
  'So11111111111111111111111111111111111111112',
]);
const SOL_CANONICAL = 'So11111111111111111111111111111111111111111';

export function normalizeMint(mint: string): string {
  return SOL_MINTS.has(mint) ? SOL_CANONICAL : mint;
}
export function currencyFor(mint: string, symbol: string | null): string {
  if (SOL_MINTS.has(mint)) return 'SOL';
  if (symbol && symbol.trim()) return symbol.trim();
  return `${mint.slice(0, 4)}..${mint.slice(-4)}`;
}
function legUsd(mint: string, amount: number, priceUsd: string | null): number | null {
  if (USD_STABLE_MINTS.has(mint)) return amount;
  if (priceUsd !== null && priceUsd !== '') {
    // A malformed/non-finite price (e.g. a bad 'NaN'/'Infinity' backfill write)
    // must degrade to null so the missing-price caveat fires — never propagate a
    // NaN into a filed tax figure (round2(NaN).toFixed → literal "NaN"). (TAX-005)
    const usd = amount * Number(priceUsd);
    return Number.isFinite(usd) ? usd : null;
  }
  return null;
}

export interface NetLeg {
  mint: string; currency: string; symbol: string | null; decimals: number;
  amount: number;        // display units
  amountRaw: bigint;     // base units (FIFO math)
  usd: number | null;    // FMV of the whole leg
}
export interface NettedGroup {
  signature: string; walletId: string | null; ts: Date; type: string;
  counterpartyAddr: string;
  fee?: { amount: string; currency: string };
  netOut: NetLeg[]; netIn: NetLeg[];
  symbolMints: Array<[string, string]>; // (currency, mint) seen — for ambiguous-symbol caveat
}

export function nettedGroups(rows: LedgerRow[], opts: { perWallet: boolean }): NettedGroup[] {
  const groups = new Map<string, LedgerRow[]>();
  for (const r of rows) {
    const key = opts.perWallet ? `${r.signature} ${r.walletId}` : r.signature;
    const g = groups.get(key);
    if (g) g.push(r); else groups.set(key, [r]);
  }

  const out: NettedGroup[] = [];
  for (const gRows of groups.values()) {
    const isOutboundFee = (r: LedgerRow): boolean => isFeeLeg(r) && r.direction === 'out';
    const feeRows = gRows.filter(isOutboundFee);
    const econRows = gRows.filter((r) => !isOutboundFee(r));

    let fee: { amount: string; currency: string } | undefined;
    if (feeRows.length > 0) {
      const sum = feeRows.reduce((acc, r) => acc + Number(r.amount), 0);
      if (sum > 0) fee = { amount: trimAmount(sum, 9), currency: 'SOL' };
    }

    const net = new Map<string, {
      mint: string; currency: string; symbol: string | null; decimals: number;
      in: number; out: number; inRaw: bigint; outRaw: bigint; priceUsd: string | null;
    }>();
    const symbolMints: Array<[string, string]> = [];
    for (const r of econRows) {
      const mint = normalizeMint(r.mint);
      const currency = currencyFor(r.mint, r.symbol);
      const e = net.get(mint) ?? { mint, currency, symbol: r.symbol, decimals: r.decimals, in: 0, out: 0, inRaw: 0n, outRaw: 0n, priceUsd: r.priceUsd };
      if (r.direction === 'in') { e.in += Number(r.amount); e.inRaw += BigInt(r.amountRaw); }
      else { e.out += Number(r.amount); e.outRaw += BigInt(r.amountRaw); }
      if (!e.priceUsd && r.priceUsd) e.priceUsd = r.priceUsd;
      if (!e.symbol && r.symbol) e.symbol = r.symbol;
      e.decimals = Math.max(e.decimals, r.decimals);
      net.set(mint, e);
      symbolMints.push([currency, mint]);
    }

    const netOut: NetLeg[] = [];
    const netIn: NetLeg[] = [];
    for (const e of net.values()) {
      const residual = e.in - e.out;
      const residualRaw = e.inRaw - e.outRaw;
      if (residualRaw === 0n) continue;
      const leg = (amt: number, raw: bigint): NetLeg => ({
        mint: e.mint, currency: e.currency, symbol: e.symbol, decimals: e.decimals,
        amount: amt, amountRaw: raw < 0n ? -raw : raw,
        usd: legUsd(e.mint, amt, e.priceUsd),
      });
      if (residualRaw > 0n) netIn.push(leg(residual, residualRaw));
      else netOut.push(leg(-residual, residualRaw));
    }

    const first = econRows[0] ?? gRows[0]!;
    const cpAddr = first.direction === 'in' ? first.fromAddress : first.toAddress;
    out.push({
      signature: first.signature,
      walletId: opts.perWallet ? first.walletId : null,
      ts: gRows[0]!.blockTime, type: (econRows[0] ?? gRows[0]!).type,
      counterpartyAddr: cpAddr, fee, netOut, netIn, symbolMints,
    });
  }
  return out;
}

export function trimAmount(value: number, decimals: number): string {
  const fixed = value.toFixed(Math.min(Math.max(decimals, 0), 20));
  return fixed.includes('.') ? fixed.replace(/0+$/, '').replace(/\.$/, '') : fixed;
}
