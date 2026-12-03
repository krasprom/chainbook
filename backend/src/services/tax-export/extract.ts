// Ledger rows → format-neutral TaxEvent[]. Two surfaces:
//   buildTaxEvents(rows) — pure transform (netting + multi-mint split), tested
//   extract(userId, filter) — DB query + counterparty labels, then buildTaxEvents
import { and, asc, eq, gte, inArray, lt } from 'drizzle-orm';
import { getDb } from '../../db/db.js';
import { transfers, contacts, contactAddresses } from '../../db/schema.js';
import { lookupKnownAddresses } from '../known-addresses.js';
import {
  tagForType,
  type TaxEvent, type Caveat, type EventKind, type AssetLeg,
} from './events.js';
import { nettedGroups, trimAmount, type NetLeg } from './netting.js';
import { excludeUnreconciledValidatorRows } from './unreconciled.js';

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
  decimals: number;
  walletId: string;
  amountRaw: string;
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

  // 2. Net each signature globally (across all wallets — self-transfers cancel).
  const symbolMints = new Map<string, Set<string>>();
  const unreconciled = excludeUnreconciledValidatorRows(kept);
  caveats.push(...unreconciled.caveats);
  const groups = nettedGroups(unreconciled.kept, { perWallet: false });

  for (const group of groups) {
    const { signature, netOut, netIn, fee } = group;

    // Record every (currency → mints) pair seen for the ambiguous-symbol scan.
    for (const [currency, mint] of group.symbolMints) {
      const seen = symbolMints.get(currency) ?? new Set<string>();
      seen.add(mint);
      symbolMints.set(currency, seen);
    }

    const groupType = group.type;
    const tag = tagForType(groupType);
    const ts = group.ts;
    const cpAddr = group.counterpartyAddr;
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
    const toLeg = (l: NetLeg): AssetLeg => ({ amount: trimAmount(l.amount, l.decimals), currency: l.currency, mint: l.mint });
    const usdStr = (n: number | null): string | undefined => (n === null ? undefined : trimAmount(n, 6));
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
        caveats.push({ kind: 'multi_asset_split', message: `Transaction touched ${netOut.length + netIn.length} assets; split into extra row(s).`, date: ts.toISOString(), txHash: signature });
      }
    } else if (netIn.length > 0) {
      const first = netIn[0]!;
      const kind: EventKind = tag === 'staking_reward' ? 'income' : 'deposit';
      events.push(attachFee({ ...base, kind, received: toLeg(first), ...withNet(first) }));
      for (const l of netIn.slice(1)) events.push(attachFee({ ...base, kind: 'deposit', received: toLeg(l), ...withNet(l) }));
      if (netIn.length > 1) {
        caveats.push({ kind: 'multi_asset_split', message: `Transaction received ${netIn.length} assets; split into separate rows.`, date: ts.toISOString(), txHash: signature });
      }
    } else {
      for (const l of netOut) events.push(attachFee({ ...base, kind: 'withdrawal', sent: toLeg(l), ...withNet(l) }));
      if (netOut.length > 1) {
        caveats.push({ kind: 'multi_asset_split', message: `Transaction sent ${netOut.length} assets; split into separate rows.`, date: ts.toISOString(), txHash: signature });
      }
    }

    // One no_price caveat per unpriced asset so the UI can show the exact
    // transaction + asset and offer a per-row "Pull price" action. An asset is
    // "resolvable" when it has a symbol (a recognised token, not a bare mint);
    // spam rows are already dropped by the `kept` filter above.
    for (const leg of [...netOut, ...netIn]) {
      if (leg.usd !== null) continue;
      // currencyFor already normalizes SOL/wSOL → 'SOL' and falls back to a
      // short-mint when there's no symbol — use it for display so wSOL shows
      // as SOL. `resolvable` still keys off the raw symbol (a bare mint = no Pull).
      const display = leg.currency;
      caveats.push({
        kind: 'no_price',
        message: `No USD price for ${display}; Net Worth left blank.`,
        txHash: signature,
        date: ts.toISOString(),
        mint: leg.mint,
        symbol: display,
        resolvable: !!(leg.symbol && leg.symbol.trim()),
      });
    }
  }

  for (const [symbol, mints] of symbolMints) {
    if (mints.size > 1 && symbol !== 'SOL') {
      caveats.push({ kind: 'ambiguous_symbol', message: `Symbol "${symbol}" maps to ${mints.size} different mints; Koinly may mis-price it.`, symbol });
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
    // pg driver returns Date; the cast guards raw-query / test stubs that pass strings.
    blockTime: r.blockTime instanceof Date ? r.blockTime : new Date(r.blockTime as unknown as string),
    direction: r.direction === 'out' ? 'out' : 'in',
    fromAddress: r.fromAddress,
    toAddress: r.toAddress,
    mint: r.mint,
    symbol: r.symbol,
    amount: r.amount,
    priceUsd: r.priceUsd,
    decimals: r.decimals,
    walletId: r.walletId,
    amountRaw: r.amountRaw,
    type: r.type,
    isSpam: r.isSpam,
    isBlocked: r.isBlocked,
    visible: r.visible,
    isRentOverhead: r.isRentOverhead,
  }));

  // Resolve counterparty labels: user contacts → curated known addresses.
  const addrs = new Set<string>();
  for (const r of ledger) addrs.add(r.direction === 'in' ? r.fromAddress : r.toAddress);
  const labelMap = new Map<string, string>();
  if (addrs.size > 0) {
    const list = [...addrs].filter(Boolean);
    const contactRows = await db
      .select({ address: contacts.address, label: contacts.label })
      .from(contacts)
      .where(and(eq(contacts.userId, userId), inArray(contacts.address, list)));
    for (const c of contactRows) labelMap.set(c.address, c.label);
    // Also resolve labels saved on a contact's additional (secondary) addresses.
    const extraRows = await db
      .select({ address: contactAddresses.address, label: contacts.label })
      .from(contactAddresses)
      .innerJoin(contacts, eq(contacts.id, contactAddresses.contactId))
      .where(and(eq(contacts.userId, userId), inArray(contactAddresses.address, list)));
    for (const e of extraRows) {
      if (!labelMap.has(e.address)) labelMap.set(e.address, e.label);
    }
    const unresolved = list.filter((a) => !labelMap.has(a));
    if (unresolved.length > 0) {
      const known = await lookupKnownAddresses(unresolved);
      for (const [addr, info] of known) labelMap.set(addr, info.name);
    }
  }

  return buildTaxEvents(ledger, { labels: labelMap });
}
