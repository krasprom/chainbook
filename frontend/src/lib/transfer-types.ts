/**
 * Predefined transfer types for the multi-select filter.
 *
 * The backend stores any string Helius gives us, but for the UI it's much
 * more useful to surface the common buckets first. The "more" group is
 * pulled in dynamically when the user types a substring that matches.
 *
 * Group labels are purely for the dropdown header — they don't change the
 * `type` value sent to the API.
 */

export interface TypeOption {
  /** Exact value sent to GET /api/transfers?types=… */
  value: string;
  /** Human label rendered in the dropdown / chip. */
  label: string;
  /** Group header in the dropdown. */
  group: 'Common' | 'Stake' | 'NFT' | 'DeFi' | 'System';
}

export const TRANSFER_TYPE_OPTIONS: ReadonlyArray<TypeOption> = [
  // Common
  { value: 'TRANSFER', label: 'Transfer', group: 'Common' },
  { value: 'SOL_TRANSFER', label: 'SOL transfer', group: 'Common' },
  { value: 'SPL_TRANSFER', label: 'SPL transfer', group: 'Common' },
  { value: 'TRANSFER_CHECKED', label: 'SPL transfer (checked)', group: 'Common' },
  { value: 'SWAP', label: 'Swap', group: 'Common' },
  { value: 'BRIDGE', label: 'Bridge', group: 'Common' },
  { value: 'FEE', label: 'Fee', group: 'Common' },
  { value: 'UNKNOWN', label: 'Unknown', group: 'Common' },

  // Stake
  { value: 'STAKE', label: 'Stake', group: 'Stake' },
  { value: 'UNSTAKE_SOL', label: 'Unstake SOL', group: 'Stake' },
  { value: 'DEACTIVATE_STAKE', label: 'Deactivate stake', group: 'Stake' },
  { value: 'WITHDRAW_STAKE', label: 'Withdraw stake', group: 'Stake' },
  { value: 'INSTANT_UNSTAKE', label: 'Instant unstake', group: 'Stake' },
  { value: 'MERGE_STAKE_ACCOUNTS', label: 'Merge stake accounts', group: 'Stake' },
  { value: 'VOTE_WITHDRAW', label: 'Vote withdraw', group: 'Stake' },
  { value: 'BOND_DEPOSIT', label: 'Bond top-up', group: 'Stake' },
  { value: 'BOND_WITHDRAW', label: 'Bond withdraw', group: 'Stake' },
  { value: 'VALIDATOR_INFLATION', label: 'Validator inflation', group: 'Stake' },
  { value: 'BLOCK_REWARD', label: 'Block rewards', group: 'Stake' },
  { value: 'MEV_COMMISSION', label: 'MEV commission', group: 'Stake' },
  { value: 'VOTE_FEES', label: 'Vote fees', group: 'Stake' },
  { value: 'VALIDATOR_ADMISSION_TICKET', label: 'Admission ticket', group: 'Stake' },
  { value: 'VALIDATOR_UNRECONCILED', label: 'Unreconciled (validator)', group: 'Stake' },

  // NFT
  { value: 'BUY_NFT', label: 'Buy NFT', group: 'NFT' },
  { value: 'SELL_NFT', label: 'Sell NFT', group: 'NFT' },
  { value: 'NFT_TRANSFER', label: 'NFT transfer', group: 'NFT' },
  { value: 'NFT_MINT', label: 'NFT mint', group: 'NFT' },
  { value: 'NFT_LISTING', label: 'NFT listing', group: 'NFT' },
  { value: 'NFT_BID', label: 'NFT bid', group: 'NFT' },
  { value: 'BURN_NFT', label: 'Burn NFT', group: 'NFT' },

  // DeFi
  { value: 'TOKEN_MINT', label: 'Mint', group: 'DeFi' },
  { value: 'SFT_MINT', label: 'SFT mint', group: 'DeFi' },
  { value: 'BURN', label: 'Burn', group: 'DeFi' },
  { value: 'CREATE_VESTING_ESCROW', label: 'Create vesting escrow', group: 'DeFi' },
  { value: 'WITHDRAW', label: 'Withdraw', group: 'DeFi' },
  { value: 'DEPOSIT', label: 'Deposit', group: 'DeFi' },
  { value: 'CLAIM', label: 'Claim', group: 'DeFi' },
  { value: 'APPROVE', label: 'Approve', group: 'DeFi' },
  { value: 'REVOKE', label: 'Revoke', group: 'DeFi' },

  // System
  { value: 'INITIALIZE_ACCOUNT', label: 'Init account', group: 'System' },
  { value: 'CREATE_ACCOUNT', label: 'Create account', group: 'System' },
  { value: 'CLOSE_ACCOUNT', label: 'Close account', group: 'System' },
  { value: 'SYNC_NATIVE', label: 'Sync native', group: 'System' },
];

export function findTypeOption(value: string): TypeOption | undefined {
  return TRANSFER_TYPE_OPTIONS.find((o) => o.value === value);
}

/**
 * Curated short forms for transfer-type badges. The Type column gets very
 * narrow once Wallet, Time, Direction, Amount, Value, Type and Counterparty
 * all share one row, and raw Helius enum values like
 * `INITIALIZE_ACCOUNT` / `FLASH_REPAY_RESERVE_LIQUIDITY` push the layout
 * around. We render the abbreviation and surface the full name in the
 * native tooltip via `title`.
 *
 * Anything not listed here falls through `shortTransferType` to a generic
 * "underscores → spaces" fallback. Add an entry only when a type would
 * otherwise visibly bleed past ~13 characters in the badge.
 */
const TRANSFER_TYPE_SHORT: Record<string, string> = {
  // Common
  TRANSFER_CHECKED: 'TRANSFER',
  // Stake
  UNSTAKE_SOL: 'UNSTAKE',
  DEACTIVATE_STAKE: 'DEACT STAKE',
  DEACTIVATE_LIQUID_STAKE: 'DEACT LST',
  WITHDRAW_STAKE: 'WD STAKE',
  WITHDRAW_UNSTAKED_DEPOSITS: 'WD UNSTAKE',
  INSTANT_UNSTAKE: 'INST UNSTAKE',
  MERGE_STAKE_ACCOUNTS: 'MERGE STAKE',
  VOTE_WITHDRAW: 'VOTE WD',
  BOND_DEPOSIT: 'BOND TOPUP',
  BOND_WITHDRAW: 'BOND WD',
  VALIDATOR_INFLATION: 'INFLATION',
  BLOCK_REWARD: 'BLOCK RWD',
  MEV_COMMISSION: 'MEV',
  VOTE_FEES: 'VOTE FEES',
  VALIDATOR_ADMISSION_TICKET: 'ADMISSION',
  VALIDATOR_UNRECONCILED: 'UNRECONCILED',
  INIT_STAKE: 'INIT STAKE',
  HARVEST_REWARD: 'REWARD',
  // NFT
  NFT_TRANSFER: 'NFT TX',
  NFT_LISTING: 'NFT LIST',
  // DeFi — Kamino lend, Meteora LP, Drift, etc. all collapse to the
  // high-level intent. The full Helius enum is preserved in the badge
  // `title` tooltip for users who care about the exact program.
  CREATE_VESTING_ESCROW: 'VESTING',
  REFRESH_OBLIGATION: 'REFRESH',
  DEPOSIT_RESERVE_LIQUIDITY_AND_OBLIGATION_COLLATERAL: 'DEPOSIT',
  DEPOSIT_OBLIGATION_COLLATERAL: 'DEPOSIT',
  BORROW_OBLIGATION_LIQUIDITY: 'BORROW',
  REPAY_OBLIGATION_LIQUIDITY: 'REPAY',
  WITHDRAW_OBLIGATION_COLLATERAL: 'WITHDRAW',
  WITHDRAW_OBLIGATION_COLLATERAL_AND_REDEEM_RESERVE_COLLATERAL: 'WITHDRAW',
  REDEEM_RESERVE_COLLATERAL: 'REDEEM',
  ADD_LIQUIDITY: 'ADD LIQ',
  ADD_BALANCE_LIQUIDITY: 'ADD LIQ',
  ADD_LIQUIDITY_BY_STRATEGY: 'ADD LIQ',
  ADD_LIQUIDITY_BY_RANGE: 'ADD LIQ',
  REMOVE_LIQUIDITY: 'REMOVE LIQ',
  REMOVE_BALANCE_LIQUIDITY: 'REMOVE LIQ',
  REMOVE_LIQUIDITY_BY_RANGE: 'REMOVE LIQ',
  WITHDRAW_LIQUIDITY: 'WD LIQ',
  OPEN_POSITION: 'OPEN POS',
  CLOSE_POSITION: 'CLOSE POS',
  // System
  INITIALIZE_ACCOUNT: 'INIT ACC',
  CREATE_ACCOUNT: 'CREATE ACC',
  CLOSE_ACCOUNT: 'CLOSE ACC',
  SYNC_NATIVE: 'SYNC SOL',
  TOKEN_MINT: 'MINT',
  SFT_MINT: 'SFT MINT',
  // Kamino / Marginfi flash-loans (Helius enums) — already collapsed in
  // TransferTable, but keep a short for any expanded leg view that surfaces
  // them raw.
  FLASH_REPAY_RESERVE_LIQUIDITY: 'FLASH REPAY',
  FLASH_BORROW_RESERVE_LIQUIDITY: 'FLASH BORROW',
  FLASH_LOAN_END: 'FLASH LOAN',
};

export function shortTransferType(value: string): string {
  const curated = TRANSFER_TYPE_SHORT[value];
  if (curated) return curated;
  // Generic fallback: underscores read as spaces. Keeps short types like
  // `BUY_NFT` → `BUY NFT` readable without a map entry.
  return value.replace(/_/g, ' ');
}
