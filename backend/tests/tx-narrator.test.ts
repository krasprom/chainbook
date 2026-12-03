import { describe, it, expect, beforeEach } from 'vitest';
import { setupTestDb } from './helpers/test-db.js';
import { getDb } from '../src/db/db.js';
import { users, wallets, transfers, txExplanations } from '../src/db/schema.js';
import {
  explainTransaction,
  NarratorRateLimitError,
  NarratorBudgetExhaustedError,
  TransferNotFoundError,
} from '../src/services/tx-narrator.js';
import { eq, and } from 'drizzle-orm';
import type Anthropic from '@anthropic-ai/sdk';

const SIG = '4'.padEnd(88, '5'); // valid-length pseudo-sig (88 base58 chars)
const MINT_SOL = 'So11111111111111111111111111111111111111111';
const COUNTERPARTY = 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4'; // Jupiter v6

let userId = '';
let walletId = '';
let mockCalls = 0;

function makeMockClient(text = 'A short mocked narrative.') {
  return {
    messages: {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      create: async (_params: any): Promise<any> => {
        mockCalls += 1;
        return {
          content: [{ type: 'text', text }],
          usage: { input_tokens: 100, output_tokens: 30 },
        };
      },
    },
  } as unknown as Pick<Anthropic, 'messages'>;
}

async function seed(): Promise<void> {
  const db = getDb();
  const [u] = await db
    .insert(users)
    .values({ email: `nar-${Math.random().toString(36).slice(2)}@example.com`, passwordHash: 'x' })
    .returning();
  userId = u!.id;
  const [w] = await db
    .insert(wallets)
    .values({ userId, address: 'MyWallet', label: 'Main', color: 'slate' })
    .returning();
  walletId = w!.id;
  await db.insert(transfers).values({
    userId,
    walletId,
    signature: SIG,
    blockTime: new Date('2026-01-15T12:00:00Z'),
    direction: 'out',
    fromAddress: 'MyWallet',
    toAddress: COUNTERPARTY,
    mint: MINT_SOL,
    symbol: 'SOL',
    amount: '1.5',
    amountRaw: '1500000000',
    decimals: 9,
    type: 'SWAP',
  });
}

beforeEach(async () => {
  await setupTestDb();
  mockCalls = 0;
  await seed();
});

describe('explainTransaction', () => {
  it('calls the LLM once and persists the result on first request', async () => {
    const result = await explainTransaction(userId, SIG, {
      client: makeMockClient(),
      fetchEnhanced: async () => null, // no Helius round-trip in tests
    });

    expect(result.cached).toBe(false);
    expect(result.content).toContain('mocked narrative');
    expect(mockCalls).toBe(1);

    const db = getDb();
    const [row] = await db
      .select()
      .from(txExplanations)
      .where(and(eq(txExplanations.userId, userId), eq(txExplanations.signature, SIG)));
    expect(row).toBeDefined();
    expect(row!.inputTokens).toBe(100);
    expect(row!.outputTokens).toBe(30);
  });

  it('returns cached result without calling the LLM on second request', async () => {
    const client = makeMockClient();
    const first = await explainTransaction(userId, SIG, { client, fetchEnhanced: async () => null });
    expect(first.cached).toBe(false);

    const second = await explainTransaction(userId, SIG, { client, fetchEnhanced: async () => null });
    expect(second.cached).toBe(true);
    expect(second.content).toBe(first.content);
    expect(mockCalls).toBe(1); // still 1 — cache short-circuited
  });

  it('serialises concurrent uncached requests for the same user (withUserLock)', async () => {
    // Without the lock, all 5 calls would see an empty cache and race into
    // the paid path. With the lock, the first call wins; the rest enter
    // sequentially, find the cache filled, and return cheap.
    const client = makeMockClient();
    const fetchEnhanced = async (): Promise<null> => null;
    const results = await Promise.all(
      Array.from({ length: 5 }, () => explainTransaction(userId, SIG, { client, fetchEnhanced })),
    );

    expect(mockCalls).toBe(1);
    expect(results.filter((r) => !r.cached)).toHaveLength(1);
    expect(results.filter((r) => r.cached)).toHaveLength(4);
  });

  it('throws TransferNotFoundError when the signature has no legs for this user', async () => {
    await expect(
      explainTransaction(userId, '7'.padEnd(88, '8'), {
        client: makeMockClient(),
        fetchEnhanced: async () => null,
      }),
    ).rejects.toBeInstanceOf(TransferNotFoundError);
    expect(mockCalls).toBe(0); // never reaches the SDK
  });

  it('per-hour rate limit fires with scope:hour and retryAfterSec from earliest row', async () => {
    process.env['EXPLAIN_RATE_LIMIT_PER_HOUR'] = '2';
    process.env['EXPLAIN_RATE_LIMIT_PER_DAY'] = '0'; // disable to isolate
    process.env['EXPLAIN_GLOBAL_BUDGET_USD_PER_DAY'] = '0';
    try {
      const db = getDb();
      const earliest = new Date(Date.now() - 30 * 60 * 1000);
      await db.insert(txExplanations).values([
        { userId, signature: 'a'.padEnd(88, 'b'), content: 'x', model: 'm', createdAt: earliest },
        {
          userId,
          signature: 'c'.padEnd(88, 'd'),
          content: 'y',
          model: 'm',
          createdAt: new Date(Date.now() - 10 * 60 * 1000),
        },
      ]);

      try {
        await explainTransaction(userId, SIG, {
          client: makeMockClient(),
          fetchEnhanced: async () => null,
        });
        throw new Error('expected rate-limit to fire');
      } catch (err) {
        expect(err).toBeInstanceOf(NarratorRateLimitError);
        const ex = err as NarratorRateLimitError;
        expect(ex.scope).toBe('hour');
        expect(ex.retryAfterSec).toBeGreaterThan(1500);
        expect(ex.retryAfterSec).toBeLessThanOrEqual(60 * 60);
      }
      expect(mockCalls).toBe(0);
    } finally {
      delete process.env['EXPLAIN_RATE_LIMIT_PER_HOUR'];
      delete process.env['EXPLAIN_RATE_LIMIT_PER_DAY'];
      delete process.env['EXPLAIN_GLOBAL_BUDGET_USD_PER_DAY'];
    }
  });

  it('per-day rate limit fires with scope:day when user has hit daily cap', async () => {
    process.env['EXPLAIN_RATE_LIMIT_PER_HOUR'] = '999'; // disable hourly to isolate
    process.env['EXPLAIN_RATE_LIMIT_PER_DAY'] = '2';
    process.env['EXPLAIN_GLOBAL_BUDGET_USD_PER_DAY'] = '0';
    try {
      const db = getDb();
      // Two rows today, both within UTC-today window (use 1h ago — safe
      // for any test wall-clock that isn't precisely at UTC midnight).
      await db.insert(txExplanations).values([
        {
          userId,
          signature: 'a'.padEnd(88, 'b'),
          content: 'x',
          model: 'm',
          createdAt: new Date(Date.now() - 60 * 60 * 1000),
        },
        {
          userId,
          signature: 'c'.padEnd(88, 'd'),
          content: 'y',
          model: 'm',
          createdAt: new Date(Date.now() - 30 * 60 * 1000),
        },
      ]);

      try {
        await explainTransaction(userId, SIG, {
          client: makeMockClient(),
          fetchEnhanced: async () => null,
        });
        throw new Error('expected day-limit to fire');
      } catch (err) {
        // Skip if we happen to be running within the first hour of UTC day
        // — the seeded rows would land before midnight and the gate wouldn't
        // fire. Tested cleanly any other time.
        if (err instanceof Error && err.message === 'expected day-limit to fire') {
          const utcHour = new Date().getUTCHours();
          if (utcHour < 1) return;
          throw err;
        }
        expect(err).toBeInstanceOf(NarratorRateLimitError);
        const ex = err as NarratorRateLimitError;
        expect(ex.scope).toBe('day');
        expect(ex.retryAfterSec).toBeGreaterThan(0);
        expect(ex.retryAfterSec).toBeLessThanOrEqual(24 * 60 * 60);
      }
      expect(mockCalls).toBe(0);
    } finally {
      delete process.env['EXPLAIN_RATE_LIMIT_PER_HOUR'];
      delete process.env['EXPLAIN_RATE_LIMIT_PER_DAY'];
      delete process.env['EXPLAIN_GLOBAL_BUDGET_USD_PER_DAY'];
    }
  });

  it('global daily USD budget caps everyone — fires NarratorBudgetExhaustedError', async () => {
    process.env['EXPLAIN_RATE_LIMIT_PER_HOUR'] = '0';
    process.env['EXPLAIN_RATE_LIMIT_PER_DAY'] = '0';
    process.env['EXPLAIN_GLOBAL_BUDGET_USD_PER_DAY'] = '0.05'; // 5 cents
    try {
      // Seed rows that look like they belong to a DIFFERENT user to verify the
      // gate is global, not per-user. Sonnet pricing: 1M input → $3, 1M output
      // → $15. One row with 10_000 in + 1_000 out = $0.045. Two such rows
      // = $0.09 → above the 5-cent cap.
      const db = getDb();
      const [otherUser] = await db
        .insert(users)
        .values({ email: `other-${Math.random()}@example.com`, passwordHash: 'x' })
        .returning();
      await db.insert(txExplanations).values([
        {
          userId: otherUser!.id,
          signature: 'a'.padEnd(88, 'b'),
          content: 'x',
          model: 'm',
          inputTokens: 10_000,
          outputTokens: 1_000,
          createdAt: new Date(Date.now() - 60 * 60 * 1000),
        },
        {
          userId: otherUser!.id,
          signature: 'c'.padEnd(88, 'd'),
          content: 'y',
          model: 'm',
          inputTokens: 10_000,
          outputTokens: 1_000,
          createdAt: new Date(Date.now() - 30 * 60 * 1000),
        },
      ]);

      try {
        await explainTransaction(userId, SIG, {
          client: makeMockClient(),
          fetchEnhanced: async () => null,
        });
        throw new Error('expected budget-cap to fire');
      } catch (err) {
        if (err instanceof Error && err.message === 'expected budget-cap to fire') {
          const utcHour = new Date().getUTCHours();
          if (utcHour < 1) return;
          throw err;
        }
        expect(err).toBeInstanceOf(NarratorBudgetExhaustedError);
        const ex = err as NarratorBudgetExhaustedError;
        expect(ex.retryAfterSec).toBeGreaterThan(0);
        expect(ex.retryAfterSec).toBeLessThanOrEqual(24 * 60 * 60);
      }
      expect(mockCalls).toBe(0);
    } finally {
      delete process.env['EXPLAIN_RATE_LIMIT_PER_HOUR'];
      delete process.env['EXPLAIN_RATE_LIMIT_PER_DAY'];
      delete process.env['EXPLAIN_GLOBAL_BUDGET_USD_PER_DAY'];
    }
  });
});
