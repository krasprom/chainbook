// DE §23 EStG private-sale report (Anlage SO style). Held >1 year => steuerfrei.
// Scope per-person pooled. Amounts in USD — convert to EUR before filing (caveat).
import type { RealizedLine } from '../events.js';
import type { GainsFormatter, FormatterContext } from '../formats/koinly.js';
import { isLongTerm, heldDays } from './holding-period.js';

const COLUMNS = ['Bezeichnung', 'Anschaffungsdatum', 'Veräußerungsdatum', 'Haltedauer (Tage)', 'Erlös (USD)', 'Anschaffungskosten (USD)', 'Gewinn/Verlust (USD)', 'steuerfrei (§23)', 'TxHash'];
function isoDate(d: Date): string { return d.toISOString().slice(0, 10); }
function units(l: RealizedLine): string {
  const s = (Number(l.unitsRaw) / 10 ** l.decimals).toFixed(Math.min(l.decimals, 9));
  return s.includes('.') ? s.replace(/0+$/, '').replace(/\.$/, '') : s;
}
function usd(n: number): string { return n.toFixed(2); }

export const deAnlageSo: GainsFormatter = {
  id: 'de-anlage-so',
  pipeline: 'gains',
  scope: 'per-person',
  matcher: 'fifo',
  jurisdiction: { id: 'de', label: 'Deutschland — Anlage SO (§23)', enabled: true },
  filename: (ctx: FormatterContext) => `chainbook-de-anlage-so-${ctx.label}-${ctx.range}.csv`,
  build(lines) {
    const sorted = [...lines].sort((a, b) =>
      a.disposedAt.getTime() - b.disposedAt.getTime() || a.txHash.localeCompare(b.txHash));
    const rows = sorted.map((l) => [
      `${units(l)} ${l.symbol}`, isoDate(l.acquiredAt), isoDate(l.disposedAt),
      String(heldDays(l.acquiredAt, l.disposedAt)),
      usd(l.proceedsUsd), usd(l.basisUsd), usd(l.gainUsd),
      isLongTerm(l.acquiredAt, l.disposedAt) ? 'ja' : 'nein', l.txHash,
    ]);
    return { columns: COLUMNS, rows };
  },
};
