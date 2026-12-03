-- One-shot backfill: pin USD-pegged stablecoin transfers to priceUsd = 1.00.
-- DefiLlama occasionally returns 0.9998 / 1.0002 (oracle drift) or NULL
-- (no datapoint within searchWidth) for these mints. For accounting we
-- treat all of them as 1:1 USD by issuer policy, so legacy rows get
-- normalised here. New transfers are pinned at sync time in
-- adapters/prices.ts (USD_STABLE_MINTS set).

UPDATE transfers
   SET price_usd = '1.00'
 WHERE mint IN (
   'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',  -- USDC
   'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB',  -- USDT
   '2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo',  -- PYUSD
   'EjmyN6qEC1Tf1JxiG1ae7UTJhUxSwk1TCWNWqxWV4J6o',  -- DAI (Wormhole)
   'USDSwr9ApdHk5bvJKMjzff41FfuX8bSxdKcR81vTwcA',   -- USDS
   'USDH1SM1ojwWUga67PGrgFWUHibbjqMvuMaDkRJTgkX',   -- USDH
   'AJ1W9A9N9dEMdVyoDiam2rV44gnBm2csrPDP7xqcapgX'   -- USDG
 )
   AND (price_usd IS DISTINCT FROM '1.00');
