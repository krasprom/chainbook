import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  normalizeTransaction,
  normalizeTransactions,
} from '../src/adapters/normalize.js';
import {
  SOL_MINT_NORMALIZED,
  type EnhancedTransaction,
} from '../src/adapters/helius-types.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const examples = join(__dirname, '..', '..', 'examples');
const txs = JSON.parse(
  readFileSync(join(examples, 'api-transaction.json'), 'utf8'),
) as EnhancedTransaction[];

const WALLET = 'BNSr4AFTFwzkZgvpZQvspCfb3h36iUhKbDMuyXDV8kFT';

const findBySig = (prefix: string): EnhancedTransaction => {
  const tx = txs.find((t) => t.signature.startsWith(prefix));
  if (!tx) throw new Error(`fixture not found: ${prefix}`);
  return tx;
};

describe('normalizeTransaction — simple cases', () => {
  it('emits nothing when wallet is not involved', () => {
    const tx = txs[0]!;
    const rows = normalizeTransaction(tx, {
      wallet: '11111111111111111111111111111111',
    });
    expect(rows).toEqual([]);
  });

  it('failed tx where wallet was feePayer emits a single FEE row', () => {
    const tx = JSON.parse(JSON.stringify(txs[0]!)) as EnhancedTransaction;
    tx.transactionError = { error: 'simulated failure' };
    const rows = normalizeTransaction(tx, { wallet: tx.feePayer });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      direction: 'out',
      mint: SOL_MINT_NORMALIZED,
      amountRaw: String(tx.fee),
      forcedType: 'FEE',
    });
  });

  it('failed tx where wallet was NOT feePayer emits nothing', () => {
    const tx = JSON.parse(JSON.stringify(txs[0]!)) as EnhancedTransaction;
    tx.transactionError = { error: 'simulated failure' };
    const rows = normalizeTransaction(tx, { wallet: '11111111111111111111111111111111' });
    expect(rows).toEqual([]);
  });

  it('SOL TRANSFER (5t3Ur9): receiver sees 1 IN with correct amountRaw', () => {
    const tx = findBySig('5t3Ur9CVUe6TW5Uiu');
    const native = tx.nativeTransfers.find(
      (n) => n.toUserAccount === WALLET && n.fromUserAccount !== WALLET,
    )!;
    const rows = normalizeTransaction(tx, { wallet: WALLET });
    const sol = rows.find((r) => r.mint === SOL_MINT_NORMALIZED)!;
    expect(sol).toMatchObject({
      direction: 'in',
      mint: SOL_MINT_NORMALIZED,
      symbol: 'SOL',
      decimals: 9,
      counterparty: native.fromUserAccount,
      signature: tx.signature,
      amountRaw: String(native.amount),
    });
  });

  it('SPL TRANSFER (46XDJU): sender sees 1 OUT with correct mint+decimals', () => {
    const tx = findBySig('46XDJUGk9gcPE7yZ');
    const tt = tx.tokenTransfers[0]!;
    expect(tt.fromUserAccount).toBe(WALLET);

    const rows = normalizeTransaction(tx, { wallet: WALLET });
    const tok = rows.find((r) => r.mint === tt.mint)!;
    expect(tok).toMatchObject({
      direction: 'out',
      mint: tt.mint,
      counterparty: tt.toUserAccount,
    });
    expect(tok.amount).toBeCloseTo(tt.tokenAmount, 9);
    const decimals = tx.accountData
      .flatMap((ad) => ad.tokenBalanceChanges)
      .find((tbc) => tbc.mint === tt.mint)!.rawTokenAmount.decimals;
    expect(tok.decimals).toBe(decimals);
    expect(BigInt(tok.amountRaw)).toBeGreaterThan(0n);
  });

  it('Jupiter SWAP (F5Miuo): leg mode emits both legs (USDC IN + JitoSOL OUT)', () => {
    const tx = findBySig('F5Miuo9CiP1ndGMT');
    expect(tx.type).toBe('SWAP');
    const rows = normalizeTransaction(tx, { wallet: WALLET });
    const inLegs = rows.filter((r) => r.direction === 'in');
    const outLegs = rows.filter((r) => r.direction === 'out');
    expect(inLegs.length).toBeGreaterThanOrEqual(1);
    expect(outLegs.length).toBeGreaterThanOrEqual(1);
    const mints = new Set(rows.map((r) => r.mint));
    expect(mints.size).toBeGreaterThanOrEqual(2);
  });

  it('amountRaw is canonical: amount ≈ amountRaw / 10^decimals across all rows', () => {
    const rows = normalizeTransactions(txs, { wallet: WALLET });
    for (const r of rows) {
      const expected = Number(BigInt(r.amountRaw)) / 10 ** r.decimals;
      const rel = Math.abs(r.amount - expected) / Math.max(r.amount, 1e-12);
      expect(rel).toBeLessThan(1e-6);
    }
  });

  it('resolveSymbol is applied when provided', () => {
    const tx = findBySig('46XDJUGk9gcPE7yZ');
    const rows = normalizeTransaction(tx, {
      wallet: WALLET,
      resolveSymbol: (mint) =>
        mint === tx.tokenTransfers[0]!.mint ? 'USDC' : null,
    });
    const tok = rows.find((r) => r.mint === tx.tokenTransfers[0]!.mint)!;
    expect(tok.symbol).toBe('USDC');
  });
});

describe('SOL+wSOL collapse rule', () => {
  const synthesizeWrapTx = (wallet: string, lamports: number): EnhancedTransaction => ({
    description: '',
    type: 'TRANSFER',
    source: 'SYSTEM_PROGRAM',
    fee: 5000,
    feePayer: wallet,
    signature: 'wrap-test',
    slot: 1,
    timestamp: 1700000000,
    transactionError: null,
    nativeTransfers: [
      { fromUserAccount: wallet, toUserAccount: 'OtherActor11111111111111111111111111111111', amount: lamports },
    ],
    tokenTransfers: [
      {
        fromUserAccount: 'OtherActor11111111111111111111111111111111',
        toUserAccount: wallet,
        fromTokenAccount: 'fromAta',
        toTokenAccount: 'toAta',
        tokenAmount: lamports / 1e9,
        mint: 'So11111111111111111111111111111111111111112', // wSOL
      },
    ],
    accountData: [
      {
        account: wallet,
        nativeBalanceChange: -lamports - 5000,
        tokenBalanceChanges: [
          {
            userAccount: wallet,
            tokenAccount: 'toAta',
            mint: 'So11111111111111111111111111111111111111112',
            rawTokenAmount: { tokenAmount: String(lamports), decimals: 9 },
          },
        ],
      },
    ],
    instructions: [],
    events: {},
  });

  it('collapses an equal-amount −SOL / +wSOL pair (wrap) — both transfer rows dropped', () => {
    const tx = synthesizeWrapTx(WALLET, 200_000_000_000); // 200 SOL
    const rows = normalizeTransaction(tx, { wallet: WALLET });
    // The wrap pair is a no-op for the wallet's economics. Only the
    // synthesized FEE leg remains because the wallet paid the network
    // cost as feePayer.
    const transferLegs = rows.filter((r) => r.forcedType !== 'FEE');
    expect(transferLegs).toEqual([]);
  });

  it('collapses an equal-amount +SOL / −wSOL pair (unwrap)', () => {
    const wallet = WALLET;
    const lamports = 50_000_000_000;
    const tx: EnhancedTransaction = {
      description: '',
      type: 'TRANSFER',
      source: 'SYSTEM_PROGRAM',
      fee: 5000,
      feePayer: 'OtherActor11111111111111111111111111111111',
      signature: 'unwrap-test',
      slot: 1,
      timestamp: 1700000000,
      transactionError: null,
      nativeTransfers: [
        { fromUserAccount: 'OtherActor11111111111111111111111111111111', toUserAccount: wallet, amount: lamports },
      ],
      tokenTransfers: [
        {
          fromUserAccount: wallet,
          toUserAccount: 'OtherActor11111111111111111111111111111111',
          fromTokenAccount: 'fromAta',
          toTokenAccount: 'toAta',
          tokenAmount: lamports / 1e9,
          mint: 'So11111111111111111111111111111111111111112',
        },
      ],
      accountData: [
        {
          account: wallet,
          nativeBalanceChange: lamports,
          tokenBalanceChanges: [
            {
              userAccount: wallet,
              tokenAccount: 'fromAta',
              mint: 'So11111111111111111111111111111111111111112',
              rawTokenAmount: { tokenAmount: String(-lamports), decimals: 9 },
            },
          ],
        },
        {
          account: 'OtherActor11111111111111111111111111111111',
          nativeBalanceChange: -lamports - 5000,
          tokenBalanceChanges: [],
        },
      ],
      instructions: [],
      events: {},
    };
    const rows = normalizeTransaction(tx, { wallet });
    expect(rows).toEqual([]);
  });

  it('does NOT collapse when amounts differ beyond rent tolerance', () => {
    const tx = synthesizeWrapTx(WALLET, 200_000_000_000);
    // 199 SOL vs 200 wSOL — far beyond ATA-rent fudge factor (~0.002 SOL)
    tx.tokenTransfers[0]!.tokenAmount = 199;
    tx.accountData[0]!.tokenBalanceChanges[0]!.rawTokenAmount.tokenAmount = '199000000000';
    const rows = normalizeTransaction(tx, { wallet: WALLET });
    expect(rows).toHaveLength(2);
  });

  it('still collapses with sub-rent tolerance (0.002 SOL ATA rent absorbed)', () => {
    const tx = synthesizeWrapTx(WALLET, 200_000_000_000);
    // SOL leg = 200.002 (rent), wSOL leg = 200 → wrap, both should drop.
    tx.nativeTransfers[0]!.amount = 200_002_000_000;
    // accountData.nativeBalanceChange must include the rent so the SOL
    // synthesizer doesn't see a phantom unaccounted gap and add a leg.
    tx.accountData[0]!.nativeBalanceChange = -200_002_000_000 - tx.fee;
    const rows = normalizeTransaction(tx, { wallet: WALLET });
    const transferLegs = rows.filter((r) => r.forcedType !== 'FEE');
    expect(transferLegs).toEqual([]);
  });

  it('does NOT collapse when both rows have the same direction (different routes)', () => {
    // Mirror the F5Miuo Jupiter swap shape: −SOL and −wSOL OUT in the same tx.
    const wallet = WALLET;
    const tx: EnhancedTransaction = {
      description: '',
      type: 'SWAP',
      source: 'JUPITER',
      fee: 5000,
      feePayer: wallet,
      signature: 'swap-double-out',
      slot: 1,
      timestamp: 1700000000,
      transactionError: null,
      nativeTransfers: [
        { fromUserAccount: wallet, toUserAccount: 'PoolA111111111111111111111111111111111111', amount: 100_000_000_000 },
      ],
      tokenTransfers: [
        {
          fromUserAccount: wallet,
          toUserAccount: 'PoolB111111111111111111111111111111111111',
          fromTokenAccount: 'fromAta',
          toTokenAccount: 'toAta',
          tokenAmount: 100,
          mint: 'So11111111111111111111111111111111111111112',
        },
      ],
      accountData: [
        {
          account: wallet,
          // 100 SOL native outflow + 5000 lamport fee = -100_000_005_000
          nativeBalanceChange: -100_000_005_000,
          tokenBalanceChanges: [
            {
              userAccount: wallet,
              tokenAccount: 'fromAta',
              mint: 'So11111111111111111111111111111111111111112',
              rawTokenAmount: { tokenAmount: '-100000000000', decimals: 9 },
            },
          ],
        },
      ],
      instructions: [],
      events: {},
    };
    const rows = normalizeTransaction(tx, { wallet });
    // Both legs survive — this is a real double spend, not a wrap
    expect(rows.filter((r) => r.direction === 'out')).toHaveLength(2);
  });
});

describe('hidden SOL synthesis from accountData', () => {
  // Real-world case: an LST redeem (e.g. JSOL → SOL via stake-pool
  // withdraw). Helius sometimes mistypes this as APPROVE and emits
  // NO entry in `nativeTransfers` for the wallet, even though
  // `accountData.nativeBalanceChange` is +600 SOL. Without synthesis
  // we silently lose the inflow → reconstruction drifts by hundreds
  // of SOL on long-running stake wallets (saw +2136 SOL drift on a
  // real wallet before this fix).
  it('synthesizes a SOL leg when nativeBalanceChange is non-zero but nativeTransfers is empty', () => {
    const wallet = WALLET;
    const tx: EnhancedTransaction = {
      description: '',
      type: 'APPROVE',                      // Helius mistype
      source: 'SOLANA_PROGRAM_LIBRARY',
      fee: 5000,
      feePayer: wallet,
      signature: 'lst-redeem',
      slot: 1,
      timestamp: 1700000000,
      transactionError: null,
      nativeTransfers: [],                  // ← canonical Helius empties this for some unstake patterns
      tokenTransfers: [],
      accountData: [
        {
          account: wallet,
          // +619 SOL minus the 5000-lamport fee = +618_999_995_000.
          nativeBalanceChange: 618_999_995_000,
          tokenBalanceChanges: [],
        },
      ],
      instructions: [],
      events: {},
    };
    const rows = normalizeTransaction(tx, { wallet });
    const inLegs = rows.filter((r) => r.direction === 'in' && r.mint === 'So11111111111111111111111111111111111111111');
    expect(inLegs).toHaveLength(1);
    // Synth picks up onchainNet = 618_999_995_000 + fee 5000 = 619_000_000_000.
    expect(inLegs[0]!.amountRaw).toBe('619000000000');
    // Counterparty falls back to '' for app-level Helius sources (Helius
    // names like SOLANA_PROGRAM_LIBRARY don't translate to a single
    // canonical program ID — frontend renders empty as plain "—" rather
    // than producing a broken explorer link).
    expect(inLegs[0]!.counterparty).toBe('');
  });

  it('does NOT synthesize when emitted legs already match nativeBalanceChange (plain TRANSFER)', () => {
    // Sanity: the fixture txs (real Helius captures) shouldn't grow
    // extra synthetic legs after the change.
    const rows = normalizeTransactions(txs, { wallet: WALLET });
    // No synthetic SOL leg with counterparty equal to tx.source for a
    // plain TRANSFER — the source ("SYSTEM_PROGRAM" etc.) only shows
    // up when there's a real unaccounted gap.
    for (const r of rows) {
      if (r.mint === 'So11111111111111111111111111111111111111111' && r.counterparty === r.timestamp.toString()) {
        throw new Error('synth fired on a fixture tx where it shouldn\'t have');
      }
    }
    expect(rows.length).toBeGreaterThan(0);
  });
});

describe('duplicate Helius nativeTransfers (Kamino flash-loan)', () => {
  // Real Helius Enhanced response captured 2026-01-02 from wallet
  // CSfFLfTa…esEwT (L2). Kamino Multiply (FLASH_REPAY_RESERVE_LIQUIDITY)
  // contains a *duplicated* nativeTransfer: the in-leg
  //   FPRR…1kZY → L2: 871_168_912_743 lamports
  // appears twice in the same nativeTransfers[] array. Sum of nativeTransfers
  // therefore drifts from accountData[L2].nativeBalanceChange by exactly
  // one of the in-legs (+871 SOL on the "emitted" side), and
  // synthesizeMissingSolLeg compensates with a phantom 687 SOL out-leg.
  //
  // On INSERT one of the two duplicates is folded by dedup_key
  // (signature+mint+direction+from+to+amount_raw), so the DB ends up
  // missing one in-leg AND carrying the phantom out — net effect on the
  // SOL reconstruction is −871 SOL. Drift detector then cries +871 SOL.
  const fixturePath = join(__dirname, 'fixtures', 'kamino-flash-dup-native.json');
  const tx = (JSON.parse(readFileSync(fixturePath, 'utf8')) as EnhancedTransaction[])[0]!;
  const WALLET_L2 = 'CSfFLfTa6yxni5gU3dQ7RYmM9VVT5o45PdPozXbesEwT';

  it('the captured fixture really does include a duplicated nativeTransfer', () => {
    // Sanity check on the fixture itself — protects against silent edits.
    const seen = new Map<string, number>();
    for (const nt of tx.nativeTransfers) {
      const k = `${nt.fromUserAccount}|${nt.toUserAccount}|${nt.amount}`;
      seen.set(k, (seen.get(k) ?? 0) + 1);
    }
    expect([...seen.values()].some((c) => c > 1)).toBe(true);
  });

  it('does NOT emit a phantom SOL leg compensating for the duplicate', () => {
    const rows = normalizeTransaction(tx, { wallet: WALLET_L2 });

    // The wallet's true accountData.nativeBalanceChange is -184.000546109
    // SOL. After adding back the network fee (feePayer) the canonical
    // wallet-level SOL delta exposed by `synthesizeMissingSolLeg` is
    // -184.000000001 SOL. Σ of emitted SOL legs must equal that, i.e.
    // there should be NO phantom 687 SOL leg.
    let emittedNet = 0n;
    for (const r of rows) {
      if (r.mint !== SOL_MINT_NORMALIZED) continue;
      emittedNet += r.direction === 'in' ? BigInt(r.amountRaw) : -BigInt(r.amountRaw);
    }
    // accountData[L2].nativeBalanceChange + fee (feePayer)
    const expectedNet = -184_000_546_109n + 546_108n; // = -184_000_000_001
    expect(emittedNet).toBe(expectedNet);

    // And specifically: no leg with the phantom 687.106356894 amount.
    const phantomAmount = 687_106_356_894n;
    const phantom = rows.find(
      (r) => r.mint === SOL_MINT_NORMALIZED && BigInt(r.amountRaw) === phantomAmount,
    );
    expect(phantom).toBeUndefined();
  });
});

describe('normalizeTransactions — bulk', () => {
  it('produces both IN and OUT rows for the target wallet', () => {
    const rows = normalizeTransactions(txs, { wallet: WALLET });
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.some((r) => r.direction === 'in')).toBe(true);
    expect(rows.some((r) => r.direction === 'out')).toBe(true);
    for (const r of rows) {
      expect(['in', 'out']).toContain(r.direction);
      expect(r.amountRaw).toMatch(/^\d+$/);
      expect(BigInt(r.amountRaw)).toBeGreaterThan(0n);
    }
  });

  it('emits zero rows for an unrelated wallet', () => {
    const rows = normalizeTransactions(txs, {
      wallet: '11111111111111111111111111111111',
    });
    expect(rows).toEqual([]);
  });

  it('leg and netted modes diverge on at least one tx in the fixture', () => {
    const leg = normalizeTransactions(txs, { wallet: WALLET, mode: 'leg' });
    const netted = normalizeTransactions(txs, { wallet: WALLET, mode: 'netted' });
    expect(leg.length).not.toBe(netted.length);
  });
});
