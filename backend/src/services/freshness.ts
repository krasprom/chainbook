/**
 * Per-wallet data freshness: is the newest on-chain signature one we've
 * already seen? Powers the "sync button turns red" hint on the Transfers
 * page.
 *
 * We compare the wallet's newest root-address signature against the set of
 * signatures we've ingested — both real transfer rows AND dropped signatures
 * (vote/compute-only, fee-payer-only, normalized to nothing). That union is
 * the key correctness point: a blockTime comparison would flag a wallet
 * stale forever whenever its tip signature carries no transfer legs, because
 * MAX(transfers.block_time) can never reach it. Membership can't.
 *
 * Cost profile: one `getSignaturesForAddress(limit: 1)` per wallet, cached
 * 60s in the adapter — the frontend only asks on page mount and after a sync
 * finishes, so this stays a handful of RPC calls per user per visit, not a
 * polling loop.
 */
import { eq, and } from 'drizzle-orm';
import { getDb } from '../db/db.js';
import { wallets, transfers, walletDroppedSigs } from '../db/schema.js';
import { getLatestOnchainSignature } from '../adapters/latest-signature.js';

export interface WalletFreshness {
  walletId: string;
  /** True when the newest on-chain signature isn't in our ingested set. */
  stale: boolean;
}

export async function getWalletsFreshness(userId: string): Promise<WalletFreshness[]> {
  const db = getDb();

  const rows = await db
    .select({ id: wallets.id, address: wallets.address })
    .from(wallets)
    // Validator accounts are synced per epoch, not per signature — their tip is always "new".
    .where(and(eq(wallets.userId, userId), eq(wallets.kind, 'wallet')));
  if (rows.length === 0) return [];

  return Promise.all(
    rows.map(async (w) => {
      const tip = await getLatestOnchainSignature(w.address);
      // Unknown → not stale: a freshness *hint* must never cry wolf because
      // an RPC probe failed or the wallet has no on-chain history.
      if (tip === null) return { walletId: w.id, stale: false };

      // Have we ingested this signature — as a real transfer or a knowingly
      // dropped one? Two cheap indexed point-lookups, either hit means fresh.
      const [seenTransfer, seenDropped] = await Promise.all([
        db
          .select({ s: transfers.signature })
          .from(transfers)
          .where(and(eq(transfers.walletId, w.id), eq(transfers.signature, tip)))
          .limit(1),
        db
          .select({ s: walletDroppedSigs.signature })
          .from(walletDroppedSigs)
          .where(and(eq(walletDroppedSigs.walletId, w.id), eq(walletDroppedSigs.signature, tip)))
          .limit(1),
      ]);
      const seen = seenTransfer.length > 0 || seenDropped.length > 0;
      return { walletId: w.id, stale: !seen };
    }),
  );
}
