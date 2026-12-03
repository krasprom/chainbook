/**
 * USD-pegged stablecoin mints on Solana — frontend mirror of backend's
 * `USD_STABLE_MINTS` (see backend/src/adapters/prices.ts). Treated as
 * exactly $1.00 USD by issuer policy. UI value cells override any stored
 * priceUsd to render `amount * 1.00` for these mints, so oracle drift
 * (DefiLlama returning 0.9998 / 1.0002) and missing datapoints (NULL
 * priceUsd → "—") never leak into the displayed value.
 *
 * Conservative list — yield-bearing wrappers (sUSDC, jlpUSDC, etc.) are
 * NOT here because their value floats.
 */
export const USD_STABLE_MINTS: ReadonlySet<string> = new Set<string>([
  'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', // USDC (Circle)
  'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', // USDT (Tether)
  '2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo', // PYUSD (PayPal)
  'EjmyN6qEC1Tf1JxiG1ae7UTJhUxSwk1TCWNWqxWV4J6o', // DAI (Wormhole)
  'USDSwr9ApdHk5bvJKMjzff41FfuX8bSxdKcR81vTwcA',  // USDS
  'USDH1SM1ojwWUga67PGrgFWUHibbjqMvuMaDkRJTgkX',  // USDH
  'AJ1W9A9N9dEMdVyoDiam2rV44gnBm2csrPDP7xqcapgX', // USDG
]);

/** Effective USD price for `mint` given the row's stored priceUsd: stable
 *  coins are pinned to 1.00, everything else passes through. Returns null
 *  when neither the override nor the stored price applies. */
export function effectivePriceUsd(mint: string, priceUsd: number | string | null | undefined): number | null {
  if (USD_STABLE_MINTS.has(mint)) return 1.0;
  if (priceUsd === null || priceUsd === undefined || priceUsd === '') return null;
  const n = Number(priceUsd);
  return isFinite(n) ? n : null;
}
