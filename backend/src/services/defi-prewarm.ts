/**
 * Eagerly trigger imports of the heavy DeFi SDK bundles at server startup
 * so the first dashboard request doesn't pay a 5-10s cold-load cost on
 * top of the actual RPC fan-out.
 *
 * Total disk size of the three protocols' SDKs is ~140 MB
 * (Kamino ~120, Meteora ~19, Jupiter ~1). Node ESM module cache dedupes
 * against subsequent `import(...)` / `require(...)` calls inside the
 * adapters, so this prewarm is the ONLY first-time eval; later calls
 * are cheap lookups.
 *
 * Fire-and-forget: failures (e.g. a missing optional SDK) are swallowed
 * — Promise.allSettled prevents an unhandled rejection bubbling.
 */
export function prewarmDefiSdks(): void {
  void Promise.allSettled([
    import('@kamino-finance/klend-sdk'),
    import('@kamino-finance/kliquidity-sdk'),
    import('@kamino-finance/kliquidity-sdk/dist/utils/utils.js'),
    import('@kamino-finance/farms-sdk'),
    import('@meteora-ag/dlmm'),
    import('@meteora-ag/cp-amm-sdk'),
    import('@meteora-ag/m3m3'),
    import('@jup-ag/limit-order-sdk-v2'),
    import('@jup-ag/dca-sdk'),
  ]).then(() => {
    console.log('[defi-prewarm] SDK imports settled');
  });
}
