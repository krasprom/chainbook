/**
 * Live Helius API tests. Skipped when HELIUS_API_KEY is not set.
 * Run with: npm test -- live.test.ts
 * Validator block additionally needs LIVE_VALIDATORS=1 (large Trillium download).
 */
import { describe, it, expect } from 'vitest';
import { createHeliusClient } from '../src/adapters/helius.js';
import { normalizeTransactions } from '../src/adapters/normalize.js';

const apiKey = process.env['HELIUS_API_KEY'];
const skip = !apiKey;
const describeFn = skip ? describe.skip : describe;

const SAMPLE_WALLET = 'BNSr4AFTFwzkZgvpZQvspCfb3h36iUhKbDMuyXDV8kFT';

describeFn('Helius live API — Enhanced + normalizer end-to-end', () => {
  const client = createHeliusClient({ apiKey: apiKey ?? '' });

  it('Enhanced API: returns parsed transactions with accountData', async () => {
    const txs = await client.getTransactionsByAddress({
      address: SAMPLE_WALLET,
      limit: 5,
    });
    expect(Array.isArray(txs)).toBe(true);
    expect(txs.length).toBeGreaterThan(0);
    for (const tx of txs) {
      expect(typeof tx.signature).toBe('string');
      expect(Array.isArray(tx.accountData)).toBe(true);
    }
  }, 30000);

  it('normalizer produces well-formed leg rows from Enhanced transactions', async () => {
    const txs = await client.getTransactionsByAddress({
      address: SAMPLE_WALLET,
      limit: 20,
    });
    const rows = normalizeTransactions(txs, { wallet: SAMPLE_WALLET });
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) {
      expect(r.amountRaw).toMatch(/^\d+$/);
    }
  }, 30000);
});

// Downloads an 8-14 MB Trillium file, so it needs its own opt-in on top of HELIUS_API_KEY.
describe.skipIf(skip || process.env['LIVE_VALIDATORS'] !== '1')('Validator module — live mainnet', () => {
  it('validator: inflation, Trillium and Jito claim agree for epoch 1050', async () => {
    const { createValidatorRpc } = await import('../src/modules/validators/rpc.js');
    const { fetchTrilliumEpoch } = await import('../src/modules/validators/trillium.js');
    const { tipDistributionAddress, claimStatusAddress } = await import('../src/modules/validators/jito.js');
    const VOTE = 'BbM5kJgrwEj3tYFfBPnjcARB54wDUHkXmLUTkazUmt2x';
    const rpc = createValidatorRpc();
    const infl = await rpc.getInflationReward(VOTE, 1054);
    expect(infl?.amount).toBe(8_460_246_003n);
    const t = await fetchTrilliumEpoch(1050);
    expect(t.kind).toBe('ok');
    const sigs = await rpc.getSignatures(await claimStatusAddress(VOTE, await tipDistributionAddress(VOTE, 1050)));
    expect(sigs).toHaveLength(1);
  }, 180_000);
});
