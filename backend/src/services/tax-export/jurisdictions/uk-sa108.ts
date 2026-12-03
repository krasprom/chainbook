// UK SA108 capital-gains report. Section 104 pooling matcher (same-day +
// 30-day + pool); per-person scope. Amounts in USD — convert to GBP at the
// HMRC monthly/spot rate before filing (disclosure surfaced by the UI).
import type { RealizedLine } from '../events.js';
import type { GainsFormatter, FormatterContext } from '../formats/koinly.js';

const COLUMNS = ['Asset', 'Disposal Date', 'Quantity', 'Proceeds (USD)', 'Allowable Cost (USD)', 'Gain/Loss (USD)', 'Matching Rule', 'TxHash'];
function isoDate(d: Date): string { return d.toISOString().slice(0, 10); }
function units(l: RealizedLine): string {
  const s = (Number(l.unitsRaw) / 10 ** l.decimals).toFixed(Math.min(l.decimals, 9));
  return s.includes('.') ? s.replace(/0+$/, '').replace(/\.$/, '') : s;
}
function usd(n: number): string { return n.toFixed(2); }

export const ukSa108: GainsFormatter = {
  id: 'uk-sa108',
  pipeline: 'gains',
  scope: 'per-person',
  matcher: 'section104',
  jurisdiction: { id: 'uk', label: 'United Kingdom — SA108', enabled: true },
  filename: (ctx: FormatterContext) => `chainbook-uk-sa108-${ctx.label}-${ctx.range}.csv`,
  build(lines) {
    const sorted = [...lines].sort((a, b) =>
      a.disposedAt.getTime() - b.disposedAt.getTime() || a.txHash.localeCompare(b.txHash));
    const rows = sorted.map((l) => [
      l.symbol, isoDate(l.disposedAt), units(l),
      usd(l.proceedsUsd), usd(l.basisUsd), usd(l.gainUsd),
      l.matchRule ?? 'section-104', l.txHash,
    ]);
    return { columns: COLUMNS, rows };
  },
};
