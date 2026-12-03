/**
 * Golden tests over REAL Helius transactions (examples/api-transaction.json, a
 * committed snapshot for the sample wallet). Each case pins a concrete
 * transaction to its exact expected normalized legs — ground truth read from the
 * raw nativeTransfers/tokenTransfers, NOT from the normalizer — so any regression
 * in leg emission, direction, amount, decimals, or counterparty-fallback is
 * caught against real-world tx shapes.
 *
 * To add a case: pick a signature prefix, read its raw transfers for the wallet,
 * and encode the legs you KNOW it should produce (from Solscan / the raw JSON).
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { normalizeTransaction } from '../src/adapters/normalize.js';
import { SOL_MINT_NORMALIZED, type EnhancedTransaction } from '../src/adapters/helius-types.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const txs = JSON.parse(
  readFileSync(join(__dirname, '..', '..', 'examples', 'api-transaction.json'), 'utf8'),
) as EnhancedTransaction[];

const WALLET = 'BNSr4AFTFwzkZgvpZQvspCfb3h36iUhKbDMuyXDV8kFT';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const JSOL = 'J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn';

interface ExpectedLeg {
  direction: 'in' | 'out';
  mint: string;
  amount: number;
  amountRaw: string;
  counterparty: string;
}
interface Case {
  sigPrefix: string;
  desc: string;
  legs: ExpectedLeg[];
}

const CASES: Case[] = [
  {
    sigPrefix: '5t3Ur9CVUe',
    desc: 'plain SOL transfer in',
    legs: [{ direction: 'in', mint: SOL_MINT_NORMALIZED, amount: 0.00001, amountRaw: '10000', counterparty: '7pn8WGrH8KqAHycg14DANpCyTNL2YDLBb4tvPuGfWi4B' }],
  },
  {
    sigPrefix: '46XDJUGk9g',
    desc: 'USDC transfer out — app-name source (SOLANA_PROGRAM_LIBRARY) keeps the real counterparty',
    legs: [{ direction: 'out', mint: USDC, amount: 1000, amountRaw: '1000000000', counterparty: '7pn8ugbmgvYKd7g3RyMRnDbYsmHZ8Lpy6GijzK4jWi4B' }],
  },
  {
    sigPrefix: 'F5Miuo9CiP',
    desc: 'Jupiter SWAP — JSOL out, USDC in (both legs to the same aggregator counterparty)',
    legs: [
      { direction: 'out', mint: JSOL, amount: 15.52, amountRaw: '15520000000', counterparty: 'HU23r7UoZbqTUuh3vA7emAGztFtqwTeVips789vqxxBw' },
      { direction: 'in', mint: USDC, amount: 1664.707647, amountRaw: '1664707647', counterparty: 'HU23r7UoZbqTUuh3vA7emAGztFtqwTeVips789vqxxBw' },
    ],
  },
  {
    sigPrefix: '4BZPoAmeSq',
    desc: 'INITIALIZE_ACCOUNT re-typed by Helius — asymmetric deposit: 70 SOL out + 5891 USDC in (both legs must survive)',
    legs: [
      { direction: 'out', mint: SOL_MINT_NORMALIZED, amount: 70, amountRaw: '70000000000', counterparty: '5yiGAF4CjscmQkUU3qz97BwXHQgvuirNuM39T4BeLF1R' },
      { direction: 'in', mint: USDC, amount: 5891.475605, amountRaw: '5891475605', counterparty: 'FkaLnX17cXZGyeu3kZGdHCNdFMJJzBrPPYVvd18B3MZp' },
    ],
  },
  {
    sigPrefix: '3nchvLKkka',
    desc: 'JSOL transfer in — PHANTOM app-name source keeps the real counterparty',
    legs: [{ direction: 'in', mint: JSOL, amount: 9.12, amountRaw: '9120000000', counterparty: 'BTqPaE2H2hLmjAQQ44r1iXrjLVoD96vWLLFcT1dwmNJ2' }],
  },
];

describe('normalize — golden legs from real transactions', () => {
  for (const c of CASES) {
    it(`${c.sigPrefix}: ${c.desc}`, () => {
      const tx = txs.find((t) => t.signature.startsWith(c.sigPrefix));
      if (!tx) throw new Error(`fixture tx not found: ${c.sigPrefix}`);
      const rows = normalizeTransaction(tx, { wallet: WALLET });
      expect(rows).toHaveLength(c.legs.length);
      c.legs.forEach((exp, i) => {
        const r = rows[i]!;
        expect(r.direction).toBe(exp.direction);
        expect(r.mint).toBe(exp.mint);
        expect(r.amount).toBe(exp.amount);
        expect(r.amountRaw).toBe(exp.amountRaw);
        expect(r.counterparty).toBe(exp.counterparty);
      });
    });
  }
});
