/** Canonical Solana mints + dashboard defaults. */

export const SOL_MINT = 'So11111111111111111111111111111111111111111';
export const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
export const USDT_MINT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';
export const PYUSD_MINT = '2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo';
export const USDS_MINT = 'USDSwr9ApdHk5bvJKMjzff41FfuX8bSxdKcR81vTwcA';
export const EURC_MINT = 'HzwqbKZw8HxMN6bF2yFZNrht3c2iXXzpKcFu7uBEDKtr';

/** Mints treated as "stablecoins" for the asset select group. */
export const STABLECOIN_MINTS = [USDC_MINT, USDT_MINT, PYUSD_MINT, USDS_MINT, EURC_MINT];

/** Default selected asset on first open. Single-asset dashboard. */
export const DEFAULT_MINT = SOL_MINT;

/** Stable per-mint colour. Brand-locked overrides for SOL and major stables. */
const FIXED_COLOR: Record<string, string> = {
  [SOL_MINT]: '#7d4eb8',
  [USDC_MINT]: '#5d8b9f',
  [USDT_MINT]: '#5d8b6e',
  [PYUSD_MINT]: '#7a6c9b',
};

/** 12 muted warm/cool tones picked to read against #faf9f5. */
const PALETTE = [
  '#92593a', '#a36e4f', '#7d4eb8', '#5d8b9f', '#5d8b6e', '#7a6c9b',
  '#b58a3a', '#b85a50', '#586e8a', '#80606e', '#3d5a4e', '#9f7e35',
];

function djb2(s: string): number {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return h >>> 0;
}

export function colorForMint(mint: string): string {
  return FIXED_COLOR[mint] ?? PALETTE[djb2(mint) % PALETTE.length]!;
}

/** Short label `So11…1111` style for the Asset multi-select trigger. */
export function shortMint(mint: string): string {
  return mint.length <= 10 ? mint : `${mint.slice(0, 4)}…${mint.slice(-4)}`;
}
