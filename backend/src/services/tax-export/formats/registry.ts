import { koinly } from './koinly.js';
import { us8949 } from '../jurisdictions/us-8949.js';
import { deAnlageSo } from '../jurisdictions/de-anlage-so.js';
import { ukSa108 } from '../jurisdictions/uk-sa108.js';
import { chValuation } from '../jurisdictions/ch-valuation.js';
import type { AnyFormatter, GainsFormatter } from './koinly.js';

export const FORMATTERS = new Map<string, AnyFormatter>([
  [koinly.id, koinly],
  [us8949.id, us8949],
  [deAnlageSo.id, deAnlageSo],
  [ukSa108.id, ukSa108],
  [chValuation.id, chValuation],
]);
export function getFormatter(id: string): AnyFormatter | undefined { return FORMATTERS.get(id); }
export const FORMAT_IDS: string[] = [...FORMATTERS.keys()];
// Gains formatters = jurisdictions (frontend builds the dropdown from this).
export const GAINS_FORMATTERS: GainsFormatter[] = [...FORMATTERS.values()].filter(
  (f): f is GainsFormatter => f.pipeline === 'gains');
