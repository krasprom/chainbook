// backend/tests/validator-schema.test.ts
import { describe, it, expect, beforeEach } from 'vitest';
import { sql } from 'drizzle-orm';
import { setupTestDb } from './helpers/test-db.js';
import { getDb } from '../src/db/db.js';
import { users, wallets, validators, validatorEpochs, validatorEpochStats, userEntitlements } from '../src/db/schema.js';

async function mkUser(): Promise<string> {
  const [u] = await getDb().insert(users).values({ email: `u${Math.random()}@x.io` }).returning({ id: users.id });
  return u!.id;
}

describe('validator module schema', () => {
  beforeEach(async () => { await setupTestDb(); });

  it('plain wallets default to kind=wallet with no validator', async () => {
    const userId = await mkUser();
    const [w] = await getDb().insert(wallets).values({ userId, address: 'A'.repeat(32), label: 'W' }).returning();
    expect(w!.kind).toBe('wallet');
    expect(w!.validatorId).toBeNull();
  });

  it('validator wallets require validator_id and cascade on validator delete', async () => {
    const db = getDb();
    const userId = await mkUser();
    const [v] = await db.insert(validators).values({ userId, voteAddress: 'V'.repeat(32), identityAddress: 'I'.repeat(32), label: 'Val' }).returning();
    await db.insert(wallets).values([
      { userId, address: 'V'.repeat(32), label: 'Val', kind: 'validator_vote', validatorId: v!.id },
      { userId, address: 'I'.repeat(32), label: 'Val', kind: 'validator_identity', validatorId: v!.id },
    ]);
    await expect(
      db.insert(wallets).values({ userId, address: 'X'.repeat(32), label: 'bad', kind: 'validator_vote' }),
    ).rejects.toThrow();
    await expect(
      db.insert(wallets).values({ userId, address: 'Y'.repeat(32), label: 'bad', kind: 'wallet', validatorId: v!.id }),
    ).rejects.toThrow();
    await db.insert(validatorEpochs).values({ validatorId: v!.id, epoch: 900, status: 'done', source: 'rpc' });
    await db.delete(validators).where(sql`${validators.id} = ${v!.id}`);
    const left = await db.select().from(wallets);
    expect(left).toHaveLength(0);
    expect(await db.select().from(validatorEpochs)).toHaveLength(0);
  });

  it('stores bigint lamports and entitlements', async () => {
    const db = getDb();
    const userId = await mkUser();
    await db.insert(validatorEpochStats).values({
      voteAddress: 'V'.repeat(32), epoch: 1050, identityAddress: 'I'.repeat(32),
      blockRewardLamports: 28_162_420_000n, voteCostLamports: null, mevToValidatorLamports: 12_278_080_000n, inflationLamports: 10_334_260_000n,
    });
    const [row] = await db.select().from(validatorEpochStats);
    expect(row!.blockRewardLamports).toBe(28_162_420_000n);
    expect(row!.voteCostLamports).toBeNull();
    await db.insert(userEntitlements).values({ userId, feature: 'validators', source: 'admin' });
    await expect(db.insert(userEntitlements).values({ userId, feature: 'validators', source: 'stripe' })).rejects.toThrow();
  });
});
