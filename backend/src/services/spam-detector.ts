/**
 * Address-poisoning (a.k.a. address spoofing) detection.
 *
 * Background: scammers generate vanity Solana addresses that share the first
 * and/or last few base58 characters with one of the victim's known addresses
 * (their own wallets, frequent counterparties). They send a tiny "dust"
 * transfer from the lookalike address so it shows up at the top of the
 * victim's transfer history. Wallet UIs typically render addresses as
 * `prefix…suffix`, so the user copies the lookalike when paying again and
 * loses funds.
 *
 * We flag an incoming transfer as `is_spam` when ALL of the following hold:
 *   1. direction === 'in'
 *   2. amount is dust (USD value < $0.10, or amount===0 for non-priced mints)
 *   3. the sender is NOT a trusted address, but its prefix and/or suffix
 *      collides with a trusted address — either an exact match, or differs
 *      by at most one character (Hamming distance ≤ 1).
 *
 * Trusted addresses come from three sources:
 *   - the user's own tracked wallets (`wallets` table)
 *   - contacts the user explicitly marked as `internal=true`
 *   - counterparties of *outgoing* transfers — addresses the user has
 *     actually sent funds to. These are the prime spoofing targets.
 *
 * The `spamReason` string is human-readable for audit.
 */
import type { WalletTransfer } from '../adapters/helius-types.js';

export interface SpamSignal {
  isSpam: boolean;
  reason: string | null;
}

export interface SpamDetectorOptions {
  /** Number of leading base58 chars to compare. */
  prefixLen?: number;
  /** Number of trailing base58 chars to compare. */
  suffixLen?: number;
  /** USD threshold below which an incoming transfer is considered "dust". */
  dustUsdThreshold?: number;
  /** Tolerated character differences within the prefix or suffix slice (one-sided fuzzy). */
  fuzzyMaxDistance?: number;
  /**
   * Combined match threshold across prefix+suffix. With prefix=5 and suffix=4
   * the total slice is 9 chars; the default ≥ 5 catches spoofs that share
   * `Gwn…7B`-style partial fingerprint without matching either side exactly.
   */
  fuzzyMinCombinedMatches?: number;
  /**
   * Optional resolver mapping mint → priceUsd at the time of `transfer`.
   * Used to convert the leg's amount to USD. If absent we treat the leg as
   * un-priced and only consider it dust when amount === 0.
   */
  priceFor?: (mint: string, timestamp: number) => number | null;
  /**
   * User-curated "always-spam" lists. A transfer whose `mint` is in
   * `spamMints` OR whose `symbol` (case-insensitive) is in `spamSymbols`
   * is flagged regardless of direction, dust threshold, or sender
   * lookalikes. Used by the `mark_spam_mint` rule so the user can
   * pre-emptively hide token-airdrop spam campaigns.
   */
  spamMints?: ReadonlySet<string>;
  spamSymbols?: ReadonlySet<string>;
}

const DEFAULTS = {
  prefixLen: 5,
  suffixLen: 4,
  dustUsdThreshold: 0.1,
  fuzzyMaxDistance: 1,
  fuzzyMinCombinedMatches: 5,
};

function hammingAtMost(a: string, b: string, maxDiff: number): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) {
      diff += 1;
      if (diff > maxDiff) return false;
    }
  }
  return true;
}

function countMatchingChars(a: string, b: string): number {
  if (a.length !== b.length) return 0;
  let n = 0;
  for (let i = 0; i < a.length; i++) if (a[i] === b[i]) n += 1;
  return n;
}

export interface SpamDetector {
  evaluate(transfer: WalletTransfer): SpamSignal;
}

export function createSpamDetector(
  trustedAddresses: ReadonlyArray<string>,
  opts: SpamDetectorOptions = {},
): SpamDetector {
  const prefixLen = opts.prefixLen ?? DEFAULTS.prefixLen;
  const suffixLen = opts.suffixLen ?? DEFAULTS.suffixLen;
  const dustUsd = opts.dustUsdThreshold ?? DEFAULTS.dustUsdThreshold;
  const maxDiff = opts.fuzzyMaxDistance ?? DEFAULTS.fuzzyMaxDistance;
  const minCombined =
    opts.fuzzyMinCombinedMatches ?? DEFAULTS.fuzzyMinCombinedMatches;
  const priceFor = opts.priceFor ?? (() => null);
  const spamMints = opts.spamMints ?? new Set<string>();
  const spamSymbols = opts.spamSymbols ?? new Set<string>();

  const trustedSet = new Set(trustedAddresses);
  const trustedSlices = trustedAddresses.map((a) => ({
    address: a,
    prefix: a.slice(0, prefixLen),
    suffix: a.slice(-suffixLen),
  }));

  return {
    evaluate(t: WalletTransfer): SpamSignal {
      // User-curated spam-mint/symbol blocklist: applies to both directions
      // (a token campaign airdrop you sent off later is still spam) and
      // bypasses the dust-window — the user has explicitly named it.
      if (spamMints.has(t.mint)) {
        return { isSpam: true, reason: 'user-marked spam mint' };
      }
      if (t.symbol && spamSymbols.has(t.symbol.toLowerCase())) {
        return { isSpam: true, reason: `user-marked spam symbol (${t.symbol})` };
      }

      if (t.direction !== 'in') return { isSpam: false, reason: null };

      const sender = t.counterparty;
      if (!sender) return { isSpam: false, reason: null };
      if (trustedSet.has(sender)) return { isSpam: false, reason: null };

      // Address-poisoning dust check runs BEFORE the price-gated dust
      // window because recomputeSpamForUser only knows the prices of the
      // current sync's blocktimes — historical rows arrive with no usable
      // price and used to slip through here (0.00001 SOL = 1e-5 amount
      // doesn't satisfy `amount < 1e-6` either, so isDust would be false
      // and the function exited early). Native-SOL lamports are exact
      // and price-independent: any incoming SOL strictly under 0.0001
      // SOL (< 100_000 lamports) from an unknown sender is poisoning.
      // Covers both the sub-100-lamport "dust spray" and the canonical
      // 0.00001 / 0.00005 / 0.00009 vanity values campaigns blast.
      if (t.mint === 'So11111111111111111111111111111111111111111') {
        try {
          if (BigInt(t.amountRaw) < 100_000n) {
            return {
              isSpam: true,
              reason: 'address-poisoning dust (<0.0001 SOL from unknown sender)',
            };
          }
        } catch {
          /* fall through */
        }
      }

      // Lookalike branch only runs for "small but priced" amounts — for
      // those a USD-denominated dust threshold makes sense.
      const price = priceFor(t.mint, t.timestamp);
      const usdValue = price != null ? t.amount * price : null;
      const isDust =
        (usdValue != null && usdValue < dustUsd) ||
        (usdValue == null && (t.amount === 0 || t.amount < 1e-6));
      if (!isDust) return { isSpam: false, reason: null };

      const senderPrefix = sender.slice(0, prefixLen);
      const senderSuffix = sender.slice(-suffixLen);

      // Score every trusted address against the sender. Pick the strongest
      // signal: exact-both > exact-one > one-side-fuzzy(≤maxDiff) > combined-
      // chars≥minCombined. The detector returns the highest-confidence match.
      let bestExactBoth: { addr: string } | null = null;
      let bestExactOne: { addr: string } | null = null;
      let bestFuzzyOne: { addr: string } | null = null;
      let bestCombined: { addr: string; matched: number } | null = null;

      for (const t of trustedSlices) {
        const pExact = t.prefix === senderPrefix;
        const sExact = t.suffix === senderSuffix;
        if (pExact && sExact) {
          bestExactBoth = { addr: t.address };
          break; // strongest possible — stop early
        }
        if (pExact || sExact) {
          if (!bestExactOne) bestExactOne = { addr: t.address };
          continue;
        }
        if (
          !bestFuzzyOne &&
          (hammingAtMost(t.prefix, senderPrefix, maxDiff) ||
            hammingAtMost(t.suffix, senderSuffix, maxDiff))
        ) {
          bestFuzzyOne = { addr: t.address };
          continue;
        }
        const matched =
          countMatchingChars(t.prefix, senderPrefix) +
          countMatchingChars(t.suffix, senderSuffix);
        if (
          matched >= minCombined &&
          (!bestCombined || matched > bestCombined.matched)
        ) {
          bestCombined = { addr: t.address, matched };
        }
      }

      const winner =
        bestExactBoth ?? bestExactOne ?? bestFuzzyOne ?? bestCombined;
      if (!winner) return { isSpam: false, reason: null };

      const fp = `${winner.addr.slice(0, prefixLen)}…${winner.addr.slice(-suffixLen)}`;
      const kind =
        winner === bestExactBoth || winner === bestExactOne
          ? 'lookalike'
          : winner === bestFuzzyOne
            ? 'fuzzy lookalike'
            : 'partial lookalike';
      return {
        isSpam: true,
        reason: `${kind} of ${fp} (address poisoning)`,
      };
    },
  };
}
