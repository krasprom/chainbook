/**
 * Live golden tests over REAL wallets with durable, user-confirmed on-chain
 * state. Skipped in CI (no HELIUS_API_KEY); run locally to catch regressions in
 * the Kamino / stake-account discovery against actual chain data — the unit
 * adapter tests stub the SDK, so nothing else exercises the real end-to-end path.
 *
 * These wallets are asserted to ALWAYS hold the state below. If that ever
 * changes, swap the wallet or update the expectation.
 */
import { describe, it, expect } from 'vitest';
import { createKaminoClient } from '../src/adapters/kamino.js';
import { getStakeAccounts } from '../src/adapters/stake-accounts.js';

const apiKey = process.env['HELIUS_API_KEY'];
const rpcUrl =
  process.env['HELIUS_RPC_URL'] || (apiKey ? `https://mainnet.helius-rpc.com/?api-key=${apiKey}` : '');
const run = rpcUrl ? describe : describe.skip;

// Always holds Kamino positions (kvaults + farm stake).
const KAMINO_WALLET = '929uD14JKyFEtkkKMpYtW1FiMfXtXouG3itkfgcWCQD4';
// Always holds a delegated on-chain SOL stake account.
const STAKE_WALLET = '4NTDrdJbsx5LFfpQkRGPKGGF3hwSejgKMF4TaKQsWGbe';

const KAMINO_KINDS = new Set(['klend_long', 'klend_short', 'kvault', 'clmm', 'farm_stake']);

run('live positions — durable-state wallets', () => {
  it(`${KAMINO_WALLET.slice(0, 8)}… holds ≥1 well-formed Kamino position`, async () => {
    const client = createKaminoClient({ rpcUrl });
    const positions = await client.getPositions(KAMINO_WALLET);
    expect(positions.length).toBeGreaterThan(0);
    for (const p of positions) {
      expect(p.protocol).toBe('kamino');
      expect(KAMINO_KINDS.has(p.kind)).toBe(true);
    }
    // Net USD is a finite number (kvault positions carry real value).
    const netUsd = await client.getNetUsd(KAMINO_WALLET);
    expect(Number.isFinite(netUsd)).toBe(true);
  }, 60_000);

  it(`${STAKE_WALLET.slice(0, 8)}… holds ≥1 well-formed SOL stake account`, async () => {
    const accts = await getStakeAccounts(STAKE_WALLET, { rpcUrl });
    expect(accts.length).toBeGreaterThan(0);
    for (const a of accts) {
      expect(typeof a.pubkey).toBe('string');
      expect(a.pubkey.length).toBeGreaterThan(0);
      expect(typeof a.stakeLamports).toBe('bigint');
      expect(typeof a.state).toBe('string');
      expect(a.state.length).toBeGreaterThan(0);
    }
    // At least one account has real delegated stake.
    expect(accts.some((a) => a.stakeLamports > 0n)).toBe(true);
  }, 60_000);
});
