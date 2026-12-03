// CH private investor: capital gains are tax-free. The relevant artifact is a
// year-end wealth valuation (Steuerwert), not a gains report — handled later
// via snapshot.ts. Listed disabled; route returns 501.
import type { GainsFormatter } from '../formats/koinly.js';
export const chValuation: GainsFormatter = {
  id: 'ch-valuation', pipeline: 'gains', scope: 'per-person', matcher: 'none',
  jurisdiction: { id: 'ch', label: 'Schweiz — Vermögenswert (coming soon)', enabled: false },
  filename: (ctx) => `chainbook-ch-valuation-${ctx.label}-${ctx.range}.csv`,
  build() { throw new Error('not_implemented: CH wealth valuation'); },
};
