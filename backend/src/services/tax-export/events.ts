// Format-neutral intermediate representation (IR) for the tax-export engine.
// `EventKind` + `tag` are the semantic denominator every output format maps
// into its own vocabulary; no Koinly-specific strings live here.
import { SYSTEM_TX_TYPES } from '../../lib/system-tx-types.js';

export type EventKind = 'trade' | 'deposit' | 'withdrawal' | 'income' | 'fee_only';
export type EventTag = 'staking_reward' | 'airdrop' | 'bridge' | 'interest' | 'fee' | null;

export interface AssetLeg {
  amount: string;
  currency: string;
  mint: string;
}

export interface FeeLeg {
  amount: string;
  currency: string;
}

export interface TaxEvent {
  ts: Date;
  kind: EventKind;
  sent?: AssetLeg;
  received?: AssetLeg;
  fee?: FeeLeg;
  netWorthUsd?: string;
  sourceType: string;
  tag: EventTag;
  counterparty?: string;
  txHash: string;
}

export type CaveatKind =
  | 'no_price' | 'multi_asset_split' | 'skipped_hidden' | 'ambiguous_symbol'
  | 'missing_proceeds' | 'zero_basis' | 'lot_underflow' | 'migrated_out' | 'migrated_in_no_basis'
  | 'fee_exceeds_proceeds' | 'validator_unreconciled';

export type Term = 'short' | 'long';
export type MatchRule = 'same-day' | '30-day' | 'section-104';
// Jurisdiction-neutral realized disposal. term/box/steuerfrei are derived by
// each jurisdiction's formatter from acquiredAt/disposedAt — NOT stored here.
export interface RealizedLine {
  walletId: string | null; mint: string; symbol: string;
  unitsRaw: bigint; decimals: number;
  acquiredAt: Date; disposedAt: Date;
  proceedsUsd: number; basisUsd: number; gainUsd: number;
  txHash: string; basisIsZero: boolean;
  // Set only by the Section 104 engine (UK). FIFO leaves it undefined; the
  // US/DE formatters don't read it.
  matchRule?: MatchRule;
}

export interface Caveat {
  kind: CaveatKind;
  message: string;
  txHash?: string;
  date?: string;          // ISO timestamp of the transaction (event ts)
  mint?: string;          // the asset the caveat concerns
  symbol?: string | null; // for display
  amount?: string;        // trimmed display quantity of the leg the caveat concerns
  resolvable?: boolean;   // asset has a known symbol → a "Pull price" action can be surfaced
}

export const BRIDGE_TYPES = new Set<string>([
  'BRIDGE', 'WORMHOLE', 'MAYAN', 'MAYAN_FINANCE', 'DEBRIDGE',
  'ALLBRIDGE', 'PORTAL', 'PORTAL_BRIDGE',
]);

// Validator module rows are income; STAKE_REWARD/REWARD stay mapped for future stake-account rewards.
export const INCOME_TYPES = new Set<string>(['STAKE_REWARD', 'REWARD', 'VALIDATOR_INFLATION', 'BLOCK_REWARD', 'MEV_COMMISSION']);

export const FEE_TYPES = new Set<string>(['FEE', ...SYSTEM_TX_TYPES]);

// SOL spent as an operating expense (validator vote fees ~2 SOL per epoch pre-Alpenglow, the 0.8 SOL admission ticket after). Tagged `fee` for the formatters, but an
// economic out-leg for netting: spending crypto is a disposal at FMV, so the gains engines relieve the lots. Gas in
// FEE_TYPES is glued to the leg it paid for instead; with no such leg (fee_only) it would vanish from the inventory.
export const EXPENSE_TYPES = new Set<string>(['VOTE_FEES', 'VALIDATOR_ADMISSION_TICKET']);

export function tagForType(type: string): EventTag {
  if (INCOME_TYPES.has(type)) return 'staking_reward';
  if (BRIDGE_TYPES.has(type)) return 'bridge';
  if (FEE_TYPES.has(type) || EXPENSE_TYPES.has(type)) return 'fee';
  return null;
}

export function isFeeLeg(row: { type: string; isRentOverhead: boolean }): boolean {
  return row.isRentOverhead || FEE_TYPES.has(row.type);
}
