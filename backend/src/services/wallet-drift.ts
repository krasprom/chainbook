/**
 * Wallet drift detector.
 *
 * Compares each wallet's reconstructed SOL balance (SUM of every SOL
 * transfer leg, regardless of visibility flags) with its current
 * on-chain SOL balance. A meaningful gap means our DB is missing legs
 * — typically the pre-#150 dedup_key bug or pre-#157 LST-redeem bug.
 * The fix for affected wallets is Force Resync.
 *
 * Important: we DON'T apply the dashboard's visibleMask here. is_spam /
 * is_blocked / is_rent_overhead legs are still real SOL movements — we
 * just hide them in the UI. Excluding them from the reconstruction
 * would artificially shift the sum (typically by the rent the wallet
 * paid for ATA opens / closes — easily a few cents on a busy wallet)
 * and make the detector cry wolf.
 *
 * SOL only for now: it's the canonical case (the dedup bug hit native
 * legs), and SPL drift overlaps with discovered-onchain mints (airdrops
 * the user never transacted with) which would create false positives.
 */
import { sql, and, eq } from 'drizzle-orm';
import { getDb } from '../db/db.js';
import { transfers, wallets } from '../db/schema.js';
import {
  getWalletBalances,
  type OnchainBalancesOptions,
} from '../adapters/onchain-balances.js';

// Native-SOL placeholder mint we write into transfers for SOL legs.
const SOL_MINT_NORMALIZED = 'So11111111111111111111111111111111111111111';

/**
 * Threshold for "meaningful" drift. 0.2 SOL ≈ $18 at $90/SOL — above the
 * noise floor (per-tx float-precision rounding, accumulated fee/rent
 * micro-rounding, residue from closed ATAs we don't track historically)
 * but still small enough to flag any real data loss worth a Resync. The
 * pre-#150 dedup_key bug surfaced as 3 SOL on Salary; pre-#157 LST-redeem
 * cost 2136 SOL on Withdraw — neither needs subtle thresholding to catch.
 * Lower thresholds (0.05) cry-wolf on long-history fee wallets.
 */
export const DRIFT_THRESHOLD_SOL = 0.2;

export interface WalletDrift {
  walletId: string;
  reconstructedSol: number;
  onchainSol: number;
  /** onchain - reconstructed; positive = DB undercounts, negative = overcounts. */
  driftSol: number;
  hasDrift: boolean;
}

export async function getWalletDriftForUser(
  userId: string,
  opts: OnchainBalancesOptions = {},
): Promise<WalletDrift[]> {
  const db = getDb();

  // Reconstructed SOL per wallet — SUM of every SOL leg, no visibility
  // filter. See module-level comment for why.
  const rows = await db
    .select({
      walletId: wallets.id,
      address: wallets.address,
      reconstructed: sql<string>`COALESCE(SUM(CASE ${transfers.direction} WHEN 'in' THEN ${transfers.amount}::numeric ELSE -${transfers.amount}::numeric END) FILTER (WHERE ${transfers.mint} = ${SOL_MINT_NORMALIZED}), 0)::text`,
    })
    .from(wallets)
    .leftJoin(transfers, and(eq(transfers.walletId, wallets.id), eq(transfers.userId, userId)))
    .where(and(eq(wallets.userId, userId), eq(wallets.kind, 'wallet')))
    .groupBy(wallets.id, wallets.address);

  // On-chain balances in parallel — adapter caches each address for 30s.
  const balances = await Promise.all(
    rows.map(async (r) => {
      const m = await getWalletBalances(r.address, opts);
      return m?.get(SOL_MINT_NORMALIZED) ?? 0;
    }),
  );

  return rows.map((r, i) => {
    const reconstructed = Number(r.reconstructed);
    const onchain = balances[i]!;
    const drift = onchain - reconstructed;
    return {
      walletId: r.walletId,
      reconstructedSol: reconstructed,
      onchainSol: onchain,
      driftSol: drift,
      hasDrift: Math.abs(drift) > DRIFT_THRESHOLD_SOL,
    };
  });
}
