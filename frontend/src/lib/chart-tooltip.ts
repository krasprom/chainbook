// ECharts renders a string `tooltip.formatter` return value as innerHTML, so any
// chain-derived string embedded here (series name = token symbol from on-chain
// metadata) MUST be HTML-escaped first — otherwise a dusted token whose symbol is
// `<img src=x onerror=…>` runs script in the app origin. Keep this renderer pure
// and escape-at-the-sink; do not move interpolation back into the SFC.

export interface TooltipRow {
  axisValue: string;
  value: [string, number | null];
  color: string;
  seriesName: string;
}

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function renderHoldingsTooltip(
  rows: TooltipRow[],
  fmtVal: (n: number) => string,
): string {
  if (!Array.isArray(rows) || rows.length === 0) return '';
  const date = new Date(rows[0]!.axisValue).toISOString().slice(0, 10);
  const lines = rows
    .map((r) => {
      const raw = r.value[1];
      const v = raw === null ? null : Number(raw) || 0;
      const display = v === null ? '—' : fmtVal(v);
      return `<div style="display:flex;align-items:center;gap:6px">
        <span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:${escapeHtml(r.color)}"></span>
        <span>${escapeHtml(r.seriesName)}</span>
        <span style="margin-left:auto;font-variant-numeric:tabular-nums">${escapeHtml(display)}</span>
      </div>`;
    })
    .join('');
  return `<div style="font-weight:500;margin-bottom:4px">${escapeHtml(date)}</div>${lines}`;
}
