/**
 * Derive USD prices from a swap's own ratio when external feeds disagree.
 *
 * Rationale: in a SWAP transaction the ratio of received-vs-spent reflects the
 * actual execution price — already net of slippage and fees. External sources
 * (DefiLlama, oracles) only give a *snapshot* in some time bucket and can be
 * off by 0.1–0.5 % for a single trade. For an accounting ledger we want the
 * two sides of a swap to balance to the cent.
 *
 * Algorithm: for each SWAP transaction, group leg-rows by mint and net them.
 * If exactly one mint has a known external price (a "trusted anchor"),
 * propagate it across the other mint(s) so total received USD == total spent USD.
 *
 * Stablecoins are preferred as anchors (USDC, USDT, PYUSD, USDe...). When no
 * stable is involved, SOL/wSOL is used. If neither side has a known price
 * (mint vs mint among illiquid tokens), the original DefiLlama prices are kept.
 */
import type { WalletTransfer } from './helius-types.js';

export interface PriceLookup {
  get(mint: string, timestamp: number): number | null;
}

export interface ImpliedPriceTable {
  /** Returns a per-(signature, mint) override, or null if none. */
  get(signature: string, mint: string): number | null;
}

const STABLE_MINTS = new Set([
  'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', // USDC
  'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', // USDT (legacy)
  'USDSwr9ApdHk5bvJKMjzff41FfuX8bSxdKcR81vTwcA', // USDS
  '2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo', // PYUSD
  'BenJy1n3WTx9mTjevqRtQRkqzMkajKEZ8ehmrV1zP1Lg', // (placeholder, kept generic)
]);

function isStable(mint: string): boolean {
  return STABLE_MINTS.has(mint);
}

const SOL_LIKE = new Set([
  'So11111111111111111111111111111111111111111',
  'So11111111111111111111111111111111111111112',
]);

function anchorScore(mint: string): number {
  // Higher = preferred as price anchor.
  if (isStable(mint)) return 3;
  if (SOL_LIKE.has(mint)) return 2;
  return 1;
}

interface MintNet {
  mint: string;
  /** Net "+amount" in human units for this mint within the tx. Positive = received. */
  netAmount: number;
  decimals: number;
}

/**
 * Build per-(signature, mint) implied prices from rows belonging to SWAP txs.
 * Non-swap rows are ignored.
 *
 * `rows` should be the leg-rows from normalizeTransactions (mode 'leg').
 * `txTypeBySig` maps signature → Helius tx type.
 * `priceLookup` is the external price oracle (DefiLlama in our case).
 */
export function buildImpliedPrices(
  rows: WalletTransfer[],
  txTypeBySig: Map<string, string>,
  priceLookup: PriceLookup,
): ImpliedPriceTable {
  const cache = new Map<string, number>(); // key = `${sig}|${mint}`

  // Group rows by signature
  const bySig = new Map<string, WalletTransfer[]>();
  for (const r of rows) {
    if (txTypeBySig.get(r.signature) !== 'SWAP') continue;
    const arr = bySig.get(r.signature) ?? [];
    arr.push(r);
    bySig.set(r.signature, arr);
  }

  for (const [sig, group] of bySig) {
    if (group.length < 2) continue;
    // Net per mint
    const netByMint = new Map<string, MintNet>();
    for (const r of group) {
      const cur = netByMint.get(r.mint) ?? { mint: r.mint, netAmount: 0, decimals: r.decimals };
      const human = Number(BigInt(r.amountRaw)) / 10 ** r.decimals;
      cur.netAmount += r.direction === 'in' ? human : -human;
      netByMint.set(r.mint, cur);
    }

    const mints = [...netByMint.values()].filter((m) => m.netAmount !== 0);
    if (mints.length < 2) continue;

    // Pick the anchor: highest score, must have a known external price
    const ts = group[0]!.timestamp;
    let anchor: MintNet | null = null;
    let anchorPrice: number | null = null;
    let anchorBest = -Infinity;
    for (const m of mints) {
      const score = anchorScore(m.mint);
      const price = priceLookup.get(m.mint, ts);
      if (price == null) continue;
      if (score > anchorBest) {
        anchorBest = score;
        anchor = m;
        anchorPrice = price;
      }
    }
    if (!anchor || anchorPrice == null) continue;

    const anchorUsd = Math.abs(anchor.netAmount) * anchorPrice;

    // Sum on each side (received vs spent)
    let receivedUsdKnown = 0;
    let receivedUnknown: MintNet[] = [];
    let spentUsdKnown = 0;
    let spentUnknown: MintNet[] = [];

    for (const m of mints) {
      const isAnchor = m.mint === anchor.mint;
      const knownPrice = isAnchor ? anchorPrice : priceLookup.get(m.mint, ts);
      const usd = knownPrice != null ? Math.abs(m.netAmount) * knownPrice : null;
      if (m.netAmount > 0) {
        if (usd != null) receivedUsdKnown += usd;
        else receivedUnknown.push(m);
      } else {
        if (usd != null) spentUsdKnown += usd;
        else spentUnknown.push(m);
      }
    }

    // Determine the canonical USD value of the swap from the anchor's side
    const anchorOnReceiving = anchor.netAmount > 0;
    const totalUsd = anchorOnReceiving ? Math.max(receivedUsdKnown, anchorUsd) : Math.max(spentUsdKnown, anchorUsd);

    // For known mints on each side, write through the anchor-implied price
    // (i.e. distribute totalUsd proportionally to what we already know on each side)
    for (const m of mints) {
      const isAnchor = m.mint === anchor.mint;
      const knownPrice = isAnchor ? anchorPrice : priceLookup.get(m.mint, ts);
      if (knownPrice == null) continue;
      // Implied price = totalUsd of this side ÷ |netAmount|, assuming this side equals totalUsd
      // (in a 2-sided swap that's exact; in multi-leg multi-mint, we keep external price).
      const sameSideMints = mints.filter((x) => Math.sign(x.netAmount) === Math.sign(m.netAmount));
      if (sameSideMints.length === 1) {
        // Sole mint on this side — implied = totalUsd / amount
        const implied = totalUsd / Math.abs(m.netAmount);
        cache.set(`${sig}|${m.mint}`, implied);
      } else {
        // Multi-mint side — keep external price (ratio is undefined)
      }
    }

    // For unknown mints, infer if they are the only one on a side and the other side is fully known
    if (receivedUnknown.length === 1 && spentUnknown.length === 0 && spentUsdKnown > 0) {
      const m = receivedUnknown[0]!;
      cache.set(`${sig}|${m.mint}`, spentUsdKnown / Math.abs(m.netAmount));
    }
    if (spentUnknown.length === 1 && receivedUnknown.length === 0 && receivedUsdKnown > 0) {
      const m = spentUnknown[0]!;
      cache.set(`${sig}|${m.mint}`, receivedUsdKnown / Math.abs(m.netAmount));
    }
  }

  return {
    get(signature, mint) {
      return cache.get(`${signature}|${mint}`) ?? null;
    },
  };
}
