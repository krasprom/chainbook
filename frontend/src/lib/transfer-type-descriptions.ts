/**
 * Plain-English descriptions for non-obvious transfer types.
 *
 * The Type badge always shows a compact abbreviation (see
 * `shortTransferType`). On hover the native browser tooltip surfaces the
 * raw Helius enum value plus — when this map has an entry — a one-line
 * description of what's actually happening on-chain. Simple types like
 * TRANSFER are intentionally absent: a plain wallet-to-wallet movement
 * doesn't need explaining.
 *
 * Keep descriptions concise (≤ 1 line, ≤ ~120 chars) and biased toward
 * "what does this mean for the user's ledger" rather than re-stating the
 * enum name.
 */

export const TRANSFER_TYPE_DESCRIPTIONS: Record<string, string> = {
  // ─── Swaps & bridges ────────────────────────────────────────────────────
  SWAP: 'DEX swap — multi-leg trade routed through an aggregator (Jupiter, Raydium, …). The wallet exchanged one asset for another in the same transaction.',
  BRIDGE:
    'Cross-chain bridge — assets moved between Solana and another chain (e.g. Wormhole, deBridge).',

  // ─── Stake / liquid staking ─────────────────────────────────────────────
  STAKE:
    'Stake / vault deposit — assets locked into a Solana stake account or a DeFi vault (Kamino, Meteora, …). Frequently emits both an out-leg of the deposited asset and an in-leg of a receipt/LP token.',
  UNSTAKE_SOL:
    'Unstake — withdrew SOL from a stake account or liquid-staking pool. May include the stake-rent (~0.00228 SOL) refund.',
  DEACTIVATE_STAKE:
    'Deactivate stake — flagged a stake account for withdrawal at the next epoch boundary. Principal still locked until activation cools down.',
  DEACTIVATE_LIQUID_STAKE:
    'Deactivate liquid stake — initiating exit from a liquid-staking pool (JSOL, mSOL, …).',
  WITHDRAW_STAKE: 'Withdraw stake — pulled SOL out of a deactivated stake account.',
  WITHDRAW_UNSTAKED_DEPOSITS:
    'Withdraw unstaked deposits — claimed previously-unstaked principal back from a liquid-staking pool.',
  INSTANT_UNSTAKE:
    'Instant unstake — paid a fee to exit a stake position immediately (no epoch wait).',
  MERGE_STAKE_ACCOUNTS:
    'Merge stake accounts — combined two stake accounts into one to simplify your stake portfolio.',
  VOTE_WITHDRAW:
    'Vote withdraw — the wallet is the withdraw authority of a validator vote account and pulled out accrued SOL (commission / rewards). The data provider reports this as Unknown; the SOL inflow shown is the actual withdraw.',
  BOND_DEPOSIT:
    'Bond top-up — deposited SOL as validator security-bond collateral (validator bond program). The bond is held in escrow and can be drawn to compensate delegators if the validator underperforms. The data provider reports this as Unknown.',
  BOND_WITHDRAW:
    'Bond withdraw — pulled SOL back out of a validator security-bond escrow (validator bond program). The data provider reports this as Unknown; the SOL inflow shown is the actual withdraw.',
  VALIDATOR_INFLATION:
    'Validator inflation — the validator’s commission on staking rewards for one epoch, credited to the vote account at the start of the next epoch. One row per epoch.',
  BLOCK_REWARD:
    'Block rewards — transaction fees the validator earned for the blocks it produced as leader during one epoch, credited to the identity account. One row per epoch.',
  MEV_COMMISSION:
    'MEV commission — the validator’s share of Jito tips for one epoch, claimed on-chain into the vote account.',
  VOTE_FEES:
    'Vote fees — what the identity account paid to submit consensus votes during one epoch (hundreds of thousands of vote transactions, summarised as one row).',
  VALIDATOR_ADMISSION_TICKET:
    'Validator admission ticket — the flat per-epoch fee the vote account pays to take part in consensus since Alpenglow (epoch 1064); it replaced per-vote transaction fees. Not a tax, despite the “VAT” nickname.',
  VALIDATOR_UNRECONCILED:
    'Unreconciled — part of this epoch’s balance change could not be matched to rewards, fees or known transfers. Use “Find transactions” to locate the movement; the row disappears once it is found.',
  INIT_STAKE: 'Initialize stake — created a fresh stake account for a future delegation.',
  HARVEST_REWARD:
    'Farm reward — protocol paid out incentive tokens (KMNO, JTO, …) for keeping the position open.',
  CLAIM:
    'Claim — pulled accrued rewards or vested tokens out of a protocol vault.',

  // ─── DeFi lending / lp ──────────────────────────────────────────────────
  DEPOSIT: 'Deposit — supplied an asset to a lending market or vault.',
  DEPOSIT_OBLIGATION_COLLATERAL:
    'Deposit collateral — added an asset as collateral to a lending obligation (Kamino, Marginfi, …).',
  DEPOSIT_RESERVE_LIQUIDITY_AND_OBLIGATION_COLLATERAL:
    'Deposit & collateralise — combined supply + collateral step in one call (Kamino lend).',
  BORROW_OBLIGATION_LIQUIDITY:
    'Borrow — drew an asset against your existing collateral on a lending market.',
  REPAY_OBLIGATION_LIQUIDITY: 'Repay — paid back borrowed liquidity to a lending market.',
  WITHDRAW: 'Withdraw — pulled an asset out of a vault, lending market or strategy.',
  WITHDRAW_OBLIGATION_COLLATERAL:
    'Withdraw collateral — pulled collateral out of a lending obligation.',
  WITHDRAW_OBLIGATION_COLLATERAL_AND_REDEEM_RESERVE_COLLATERAL:
    'Withdraw & redeem — combined collateral + supply withdrawal in one call.',
  REDEEM_RESERVE_COLLATERAL: 'Redeem collateral — burnt cToken shares back into the underlying asset.',
  REFRESH_OBLIGATION:
    'Refresh — protocol-side health check on your lending obligation. No actual asset movement.',
  ADD_LIQUIDITY: 'Add liquidity — supplied tokens to a liquidity pool, received LP shares.',
  ADD_BALANCE_LIQUIDITY: 'Add balanced liquidity — paired-asset deposit into a DLMM / CLMM pool.',
  ADD_LIQUIDITY_BY_STRATEGY: 'Add liquidity (strategy) — automated rebalanced LP deposit.',
  ADD_LIQUIDITY_BY_RANGE: 'Add liquidity (range) — concentrated-liquidity deposit into a price range.',
  REMOVE_LIQUIDITY: 'Remove liquidity — pulled the wallet share back out of a pool.',
  REMOVE_BALANCE_LIQUIDITY: 'Remove balanced liquidity — paired-asset withdraw from a DLMM / CLMM pool.',
  REMOVE_LIQUIDITY_BY_RANGE: 'Remove liquidity (range) — pulled out from a concentrated-liquidity range.',
  WITHDRAW_LIQUIDITY: 'Withdraw liquidity — closed an LP position.',
  OPEN_POSITION: 'Open position — created a perp / CLMM / leveraged-yield position.',
  CLOSE_POSITION: 'Close position — settled and closed a perp / CLMM / leveraged-yield position.',
  CREATE_VESTING_ESCROW: 'Create vesting — locked tokens behind a release schedule.',

  // ─── Flash-loans ────────────────────────────────────────────────────────
  FLASH_REPAY_RESERVE_LIQUIDITY:
    'Flash-loan repay — the closing leg of a same-transaction borrow/repay sequence. The wallet borrowed at the top of the tx and is paying back here.',
  FLASH_BORROW_RESERVE_LIQUIDITY:
    'Flash-loan borrow — opened a same-transaction borrow that must be repaid before the tx commits.',
  FLASH_LOAN_END:
    'Flash-loan close — marker emitted at the end of a flash-loan sequence.',

  // ─── Token / system housekeeping ────────────────────────────────────────
  INITIALIZE_ACCOUNT:
    'Initialize account — created a fresh token-account so the wallet can hold this mint. Helius types one-sided receipts this way when the ATA was opened in the same tx as the credit; the actual asset movement is in the linked legs.',
  CREATE_ACCOUNT:
    'Create account — bootstrapped a new on-chain account (token, stake, escrow, …). Sub-cent rent fee usually attached.',
  CLOSE_ACCOUNT:
    'Close account — destroyed an emptied account and refunded the ~0.00204 SOL ATA rent back to the wallet.',
  SYNC_NATIVE:
    'Sync native — rebalanced a wSOL ATA against the underlying SOL. No real value moved.',
  TOKEN_MINT:
    'Token mint — minted a new SPL token directly into the wallet (LST rebase, NFT mint, etc.).',
  APPROVE:
    'Approve — granted a delegate permission to move tokens on the wallet\'s behalf. No assets moved yet.',
  REVOKE:
    'Revoke — withdrew a previously-granted delegate permission.',
  BURN: 'Burn — destroyed tokens. Permanent supply reduction.',

  // ─── NFTs ───────────────────────────────────────────────────────────────
  BUY_NFT: 'Bought an NFT on a marketplace (Magic Eden, Tensor, …).',
  SELL_NFT: 'Sold an NFT on a marketplace.',
  NFT_TRANSFER: 'NFT transfer between wallets.',
  NFT_MINT: 'Minted a new NFT.',
  NFT_LISTING: 'Listed an NFT for sale.',
  NFT_BID: 'Placed or fulfilled an NFT bid.',
  BURN_NFT: 'Burnt an NFT.',

  // ─── Catch-all ──────────────────────────────────────────────────────────
  UNKNOWN:
    "Unknown — Helius couldn't classify the transaction. Inspect the counterparty / signature on Solscan if anything looks off.",
  FEE: 'Network fee — the wallet only paid the slot fee. No on-chain value moved beyond the fee itself.',
};

/**
 * Compose the hover-tooltip text for a transfer-type badge. Returns the
 * raw Helius enum + (when known) a plain-English description on the next
 * line. Returns `null` for truly trivial types where the abbreviation
 * already says everything (plain TRANSFER, SOL_TRANSFER, …).
 */
export function describeTransferType(
  type: string,
  rawType: string | null,
): string | null {
  const description = TRANSFER_TYPE_DESCRIPTIONS[type] ?? null;
  // Trivial types stay quiet — TRANSFER means transfer.
  if (!description) return rawType && rawType !== type ? `Helius type: ${rawType}` : null;
  if (rawType && rawType !== type) return `${description}\n\nHelius type: ${rawType}`;
  return description;
}
