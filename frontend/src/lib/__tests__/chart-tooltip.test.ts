import { describe, it, expect } from 'vitest';
import { renderHoldingsTooltip, escapeHtml, type TooltipRow } from '../chart-tooltip';

const fmt = (n: number) => n.toFixed(2);

function row(seriesName: string, value: number | null): TooltipRow {
  return { axisValue: '2026-01-01T00:00:00.000Z', value: ['2026-01-01', value], color: '#525252', seriesName };
}

describe('renderHoldingsTooltip', () => {
  it('escapes an attacker-controlled series name (token symbol from chain metadata)', () => {
    const html = renderHoldingsTooltip([row('<img src=x onerror=alert(1)> · Balance', 5)], fmt);
    // The dusted-token XSS vector: the symbol must never reach the tooltip innerHTML
    // as a live tag. Escaping the angle brackets neutralises it (the inert text
    // "onerror=" may remain — harmless once "<"/">" are entities).
    expect(html).not.toContain('<img');
    expect(html).not.toContain('onerror=alert(1)>');
    expect(html).toContain('&lt;img');
  });

  it('renders a benign series name and its formatted value', () => {
    const html = renderHoldingsTooltip([row('SOL · Balance', 12.5)], fmt);
    expect(html).toContain('SOL · Balance');
    expect(html).toContain('12.50');
  });

  it('renders an em dash for a null value', () => {
    const html = renderHoldingsTooltip([row('SOL · Balance', null)], fmt);
    expect(html).toContain('—');
  });

  it('escapeHtml neutralises the five HTML metacharacters', () => {
    expect(escapeHtml(`<>&"'`)).toBe('&lt;&gt;&amp;&quot;&#39;');
  });
});
