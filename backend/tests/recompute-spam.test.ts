/**
 * Equivalence + correctness tests for recomputeSpamForUser (audit 2026-06,
 * Wave 3). Pins the observable behavior so the per-row-loop → set-based-UPDATE
 * refactor can be verified to produce identical is_spam flags.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { eq, and } from 'drizzle-orm';
import { setupTestDb } from './helpers/test-db.js';
import { getDb } from '../src/db/db.js';
import { users, wallets, transfers, rules as rulesTable } from '../src/db/schema.js';
import { recomputeSpamForUser } from '../src/services/sync.js';

const SOL = 'So11111111111111111111111111111111111111111';
const SCAM = 'ScamMint1111111111111111111111111111111111';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

let userId = '';
let walletId = '';

async function seedTransfer(opts: {
  direction: 'in' | 'out';
  mint: string;
  symbol?: string;
  amount: string;
  amountRaw: string;
  from?: string;
  to?: string;
  isSpam?: boolean;
  sig?: string;
}): Promise<string> {
  const db = getDb();
  const [row] = await db
    .insert(transfers)
    .values({
      userId,
      walletId,
      signature: opts.sig ?? `sig-${Math.random()}`,
      blockTime: new Date('2025-01-01T00:00:00Z'),
      direction: opts.direction,
      fromAddress: opts.from ?? 'Sender1111111111111111111111111111111111111',
      toAddress: opts.to ?? 'MyWallet111111111111111111111111111111111111',
      mint: opts.mint,
      symbol: opts.symbol ?? null,
      amount: opts.amount,
      amountRaw: opts.amountRaw,
      decimals: 9,
      isSpam: opts.isSpam ?? false,
    })
    .returning({ id: transfers.id });
  return row!.id;
}

async function isSpam(id: string): Promise<boolean> {
  const db = getDb();
  const [r] = await db.select({ isSpam: transfers.isSpam }).from(transfers).where(eq(transfers.id, id));
  return r!.isSpam;
}

beforeAll(async () => {
  process.env['JWT_SECRET'] = 'test-secret';
  await setupTestDb();
  const db = getDb();
  const [u] = await db.insert(users).values({ email: 'spam@test.local' }).returning({ id: users.id });
  userId = u!.id;
  const [w] = await db
    .insert(wallets)
    .values({ userId, address: 'MyWallet111111111111111111111111111111111111', label: 'W' })
    .returning({ id: wallets.id });
  walletId = w!.id;
});

describe('recomputeSpamForUser', () => {
  it('flags poison-dust SOL, honors the mint blocklist, and clears stale flags', async () => {
    // Add a mark_spam_mint rule blocklisting SCAM.
    const db = getDb();
    await db.insert(rulesTable).values({
      userId,
      ruleType: 'mark_spam_mint',
      enabled: true,
      config: { mints: [SCAM], symbols: [] },
    });

    // 1. Tiny incoming SOL dust → poison heuristic flags it (no price needed).
    const dust = await seedTransfer({ direction: 'in', mint: SOL, amount: '0.00001', amountRaw: '10000' });
    // 2. Incoming SCAM mint → blocklist flags it.
    const scamIn = await seedTransfer({ direction: 'in', mint: SCAM, symbol: 'SCAM', amount: '5', amountRaw: '5' });
    // 3. Outgoing SCAM mint → blocklist flags BOTH directions.
    const scamOut = await seedTransfer({ direction: 'out', mint: SCAM, symbol: 'SCAM', amount: '5', amountRaw: '5' });
    // 4. Normal USDC → never spam.
    const clean = await seedTransfer({ direction: 'in', mint: USDC, symbol: 'USDC', amount: '100', amountRaw: '100' });
    // 5. A row INCORRECTLY pre-marked spam that should be CLEARED (normal USDC).
    const staleSpam = await seedTransfer({ direction: 'in', mint: USDC, symbol: 'USDC', amount: '50', amountRaw: '50', isSpam: true });

    await recomputeSpamForUser(userId, { get: () => null });

    expect(await isSpam(dust)).toBe(true);
    expect(await isSpam(scamIn)).toBe(true);
    expect(await isSpam(scamOut)).toBe(true);
    expect(await isSpam(clean)).toBe(false);
    expect(await isSpam(staleSpam)).toBe(false); // cleared
  });

  it('is idempotent — a second run changes nothing', async () => {
    const db = getDb();
    const before = await db
      .select({ id: transfers.id, isSpam: transfers.isSpam })
      .from(transfers)
      .where(eq(transfers.userId, userId));
    await recomputeSpamForUser(userId, { get: () => null });
    const after = await db
      .select({ id: transfers.id, isSpam: transfers.isSpam })
      .from(transfers)
      .where(eq(transfers.userId, userId));
    const beforeMap = new Map(before.map((r) => [r.id, r.isSpam]));
    for (const r of after) expect(r.isSpam).toBe(beforeMap.get(r.id));
    void and;
  });
});
