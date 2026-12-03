// IRS Form 8949 (per-lot capital gains). Box I/L hardcoded — self-custody
// noncovered/no-form. term derived from the calendar holding-period rule.
import type { RealizedLine } from '../events.js';
import type { GainsFormatter, FormatterContext, GainsBuildOptions } from '../formats/koinly.js';
import { isLongTerm } from './holding-period.js';

const COLUMNS = ['Description', 'Date Acquired', 'Date Sold', 'Proceeds (USD)', 'Cost Basis (USD)', 'Gain/Loss (USD)', 'Term', '8949 Box', 'TxHash'];
function walletLabel(l: RealizedLine, labels: Map<string, string>): string {
  return l.walletId ? labels.get(l.walletId) ?? l.walletId : '—';
}
function isoDate(d: Date): string { return d.toISOString().slice(0, 10); }
function units(l: RealizedLine): string {
  const s = (Number(l.unitsRaw) / 10 ** l.decimals).toFixed(Math.min(l.decimals, 9));
  return s.includes('.') ? s.replace(/0+$/, '').replace(/\.$/, '') : s;
}
function usd(n: number): string { return n.toFixed(2); }

export const us8949: GainsFormatter = {
  id: 'us-8949',
  pipeline: 'gains',
  scope: 'per-wallet',
  matcher: 'fifo',
  jurisdiction: { id: 'us', label: 'United States — Form 8949', enabled: true },
  filename: (ctx: FormatterContext) => `chainbook-us-8949-${ctx.label}-${ctx.range}.csv`,
  build(lines, opts?: GainsBuildOptions) {
    const wc = opts?.walletColumn;
    const withTerm = lines.map((l) => ({ l, lt: isLongTerm(l.acquiredAt, l.disposedAt) }));
    // With a Wallet column, group by wallet first (so each wallet's lots read as
    // a block) then by term/date — matching the per-wallet FIFO scope. Without
    // it, the original term-then-date order is preserved.
    withTerm.sort((a, b) =>
      (wc ? walletLabel(a.l, wc.labels).localeCompare(walletLabel(b.l, wc.labels)) : 0)
      || (a.lt === b.lt ? 0 : a.lt ? 1 : -1)
      || a.l.disposedAt.getTime() - b.l.disposedAt.getTime()
      || a.l.txHash.localeCompare(b.l.txHash));
    const rows = withTerm.map(({ l, lt }) => {
      const base = [
        `${units(l)} ${l.symbol}`, isoDate(l.acquiredAt), isoDate(l.disposedAt),
        usd(l.proceedsUsd), usd(l.basisUsd), usd(l.gainUsd),
        lt ? 'Long' : 'Short', lt ? 'L' : 'I', l.txHash,
      ];
      return wc ? [walletLabel(l, wc.labels), ...base] : base;
    });
    return { columns: wc ? ['Wallet', ...COLUMNS] : COLUMNS, rows };
  },
};
