import 'dotenv/config';

// Disable live DeFi-adapter enrichment by default in tests. Adapter-specific
// tests (`kamino-adapter.test.ts`, `meteora-adapter.test.ts`) build the
// client directly via `sdkOverride` and don't go through getHoldings.
// Without this guard, dashboard-holdings tests would lazy-load heavy SDKs
// (~80MB combined) and hit Helius RPC for every fake test wallet.
process.env['KAMINO_ENABLED'] ??= 'false';
process.env['METEORA_ENABLED'] ??= 'false';
process.env['JUPITER_ENABLED'] ??= 'false';
// Same idea for the Jupiter verified-tokens lookup — pure HTTP call to
// lite-api.jup.ag, would flake tests under rate-limit conditions.
process.env['JUPITER_VERIFIED_ENABLED'] ??= 'false';
// Wallet-import preflight does live RPC calls (getVoteAccounts +
// getSignaturesForAddress). The dedicated wallet-import-guard.test.ts
// suite drives the fn directly with mocked fetch — every *other* test
// that creates a wallet via POST /api/wallets should skip the check.
process.env['WALLET_IMPORT_GUARD_ENABLED'] ??= 'false';
// DefiLlama historical prices are the last live dependency in the sync path.
// Sync-mechanics tests (cursor, windowing, leg insertion) don't mock the price
// fetch and would otherwise hit coins.llama.fi — flaky and slow (a throttled
// 429 now triggers retry-with-backoff). Pin them network-free; tests that need
// real prices pass `fetchImpl` + `networkEnabled` explicitly.
process.env['PRICES_NETWORK_ENABLED'] ??= 'false';
