import { describe, it, expect, beforeEach } from 'vitest';
import { setupTestDb } from './helpers/test-db.js';
import { getDb } from '../src/db/db.js';
import { users, wallets, transfers } from '../src/db/schema.js';
import { runGains, _resetGainsCacheForTests } from '../src/services/tax-export/gains.js';

const SOL = 'So11111111111111111111111111111111111111111';
const UNREC_SIG = 'epoch:900:VALIDATOR_UNRECONCILED:Aaa';
const TOGGLES = { untrackedOut: 'migrate' as const, untrackedIn: 'zero' as const };
let userId = '';
let walletId = '';

async function tx(sig: string, dir: 'in' | 'out', type: string, ts: string): Promise<void> {
  await getDb().insert(transfers).values({
    userId, walletId, signature: sig, blockTime: new Date(ts), direction: dir,
    fromAddress: dir === 'in' ? 'EXT' : 'Aaa', toAddress: dir === 'in' ? 'Aaa' : 'EXT',
    mint: SOL, symbol: 'SOL', amount: '1', amountRaw: '1000000000', decimals: 9,
    type, priceUsd: '150', isSpam: false, isBlocked: false, visible: true, isRentOverhead: false,
  });
}

beforeEach(async () => {
  await setupTestDb();
  _resetGainsCacheForTests();
  const db = getDb();
  const [u] = await db.insert(users).values({ email: 'unrec@test.local' }).returning({ id: users.id });
  userId = u!.id;
  const [w] = await db.insert(wallets).values({ userId, address: 'Aaa', label: 'W', internal: true }).returning({ id: wallets.id });
  walletId = w!.id;
  await tx('buy', 'in', 'TRANSFER', '2025-01-01T00:00:00Z');
  await tx(UNREC_SIG, 'out', 'VALIDATOR_UNRECONCILED', '2025-06-01T00:00:00Z');
});

describe('gains: unreconciled validator rows', () => {
  for (const [matcher, scope] of [['fifo', 'per-wallet'], ['section104', 'per-person']] as const) {
    it(`${matcher}: an unreconciled out row is no disposal, only a dated caveat`, async () => {
      const r = await runGains(userId, scope, matcher, {}, TOGGLES);
      expect(r.disposals).toHaveLength(0);
      const c = r.caveats.filter((x) => x.kind === 'validator_unreconciled');
      expect(c).toEqual([expect.objectContaining({ txHash: UNREC_SIG, date: '2025-06-01T00:00:00.000Z' })]);

      const outside = await runGains(userId, scope, matcher, { from: new Date('2025-07-01T00:00:00Z') }, TOGGLES);
      expect(outside.caveats.filter((x) => x.kind === 'validator_unreconciled')).toHaveLength(0);
    });
  }
});
