/**
 * A validator's withdraw-authority wallet pulling SOL out of its vote account
 * (Vote program `Withdraw`, e.g. accrued commission/rewards) comes back from
 * Helius as UNKNOWN with no nativeTransfers — the SOL only shows up as an
 * accountData balance delta, which synthesizeMissingSolLeg recovers. Showing
 * "Unknown" next to a +22 SOL credit is unhelpful. `detectVoteWithdrawals`
 * flags these by two signals: the tx touches the Vote program AND the wallet
 * nets positive SOL. It must NOT fire on Vote txs where no SOL arrives (a
 * plain vote / authorize instruction).
 */
import { describe, it, expect } from 'vitest';
import {
  normalizeTransaction,
  detectVoteWithdrawals,
} from '../src/adapters/normalize.js';
import { type EnhancedTransaction } from '../src/adapters/helius-types.js';

const WALLET = 'HRvUxVzm3jeugkQ6rDiW9GypReF4miv3B8aWddQyH5fy';
const VOTE_ACCOUNT = '5afRnmkFn1pRU9oussqwk1RRBVyoDgUkL16Jz4qNf574';
const VOTE_PROGRAM = 'Vote111111111111111111111111111111111111111';

// UNKNOWN tx that is really a vote-account withdraw: no nativeTransfer, but
// accountData shows the wallet gaining 22 SOL and the vote account losing it.
function voteWithdrawTx(sig: string): EnhancedTransaction {
  return {
    signature: sig,
    timestamp: 1767300000,
    type: 'UNKNOWN',
    source: 'UNKNOWN',
    fee: 10000,
    feePayer: WALLET,
    slot: 430026271,
    nativeTransfers: [],
    tokenTransfers: [],
    accountData: [
      { account: WALLET, nativeBalanceChange: 22000000000, tokenBalanceChanges: [] },
      { account: VOTE_ACCOUNT, nativeBalanceChange: -22000000000, tokenBalanceChanges: [] },
    ],
    instructions: [
      { programId: VOTE_PROGRAM, accounts: [VOTE_ACCOUNT, WALLET], data: '', innerInstructions: [] },
    ],
  } as unknown as EnhancedTransaction;
}

// A Vote-program tx with no SOL arriving on the wallet (e.g. a vote /
// authorize instruction the wallet paid the fee for). Must NOT be re-tagged.
function votePlainTx(sig: string): EnhancedTransaction {
  return {
    signature: sig,
    timestamp: 1767300000,
    type: 'UNKNOWN',
    source: 'UNKNOWN',
    fee: 5000,
    feePayer: WALLET,
    slot: 430026300,
    nativeTransfers: [],
    tokenTransfers: [],
    accountData: [{ account: WALLET, nativeBalanceChange: -5000, tokenBalanceChanges: [] }],
    instructions: [
      { programId: VOTE_PROGRAM, accounts: [VOTE_ACCOUNT, WALLET], data: '', innerInstructions: [] },
    ],
  } as unknown as EnhancedTransaction;
}

const opts = { wallet: WALLET };

describe('detectVoteWithdrawals', () => {
  it('flags an UNKNOWN Vote-program tx where the wallet nets positive SOL', () => {
    const tx = voteWithdrawTx('voteWdSig11111111111111111111111111111111');
    const legs = normalizeTransaction(tx, opts);
    const flagged = detectVoteWithdrawals(legs, new Map([[tx.signature, tx]]));
    expect(flagged.has(tx.signature)).toBe(true);
  });

  it('does NOT flag a Vote-program tx with no SOL inflow', () => {
    const tx = votePlainTx('votePlainSig1111111111111111111111111111');
    const legs = normalizeTransaction(tx, opts);
    const flagged = detectVoteWithdrawals(legs, new Map([[tx.signature, tx]]));
    expect(flagged.has(tx.signature)).toBe(false);
  });
});

// Mainnet 22tvy4aQES…: Withdraw (discriminant 3, 3.6 SOL) from the vote account to
// a third wallet, fee paid by the identity. Instruction accounts: [vote, recipient, authority].
const IDENTITY = '3x9nibnhgBHWKMRiGnsXJELRBjviQpKyigfrXtKW27KJ';
const RECIPIENT = '2n5KTrz1b5MLkPATsosHJhc9JsRtnMxAEq1mWHZiHsZR';
const WITHDRAWER = '7BWGRwD8mCJt5Gf62jhNxfvmWDgNVJQSkfwbNk1Uu7Gm';
function mainnetWithdrawTx(): EnhancedTransaction {
  return {
    signature: '22tvy4aQESbamWHtkD9svatZ',
    timestamp: 1708367102,
    type: 'UNKNOWN',
    source: 'UNKNOWN',
    fee: 10000,
    feePayer: IDENTITY,
    slot: 249192329,
    nativeTransfers: [],
    tokenTransfers: [],
    accountData: [
      { account: IDENTITY, nativeBalanceChange: -10000, tokenBalanceChanges: [] },
      { account: RECIPIENT, nativeBalanceChange: 3600000000, tokenBalanceChanges: [] },
      { account: VOTE_ACCOUNT, nativeBalanceChange: -3600000000, tokenBalanceChanges: [] },
    ],
    instructions: [
      { programId: VOTE_PROGRAM, accounts: [VOTE_ACCOUNT, RECIPIENT, WITHDRAWER], data: '4HSo5Vtj78vSyKZ9', innerInstructions: [] },
    ],
  } as unknown as EnhancedTransaction;
}

describe('vote-account side of a Withdraw', () => {
  it('flags the vote account’s outflow and names the recipient as counterparty', () => {
    const tx = mainnetWithdrawTx();
    const legs = normalizeTransaction(tx, { wallet: VOTE_ACCOUNT });
    expect(legs).toMatchObject([{ direction: 'out', amountRaw: '3600000000', counterparty: RECIPIENT }]);
    expect(detectVoteWithdrawals(legs, new Map([[tx.signature, tx]])).has(tx.signature)).toBe(true);
  });

  it('names the vote account as counterparty on the recipient side', () => {
    const legs = normalizeTransaction(mainnetWithdrawTx(), { wallet: RECIPIENT });
    expect(legs).toMatchObject([{ direction: 'in', amountRaw: '3600000000', counterparty: VOTE_ACCOUNT }]);
  });

  it('does NOT flag a vote-account creation the wallet funds (InitializeAccount, not Withdraw)', () => {
    const NEW_VOTE = '9QU2QSxhb24FUX3Tu2FpczXjpK3VYrvRudywSZaM29mF';
    const tx = {
      ...mainnetWithdrawTx(),
      signature: 'createVoteSig',
      accountData: [
        { account: IDENTITY, nativeBalanceChange: -27000000, tokenBalanceChanges: [] },
        { account: NEW_VOTE, nativeBalanceChange: 26990000, tokenBalanceChanges: [] },
      ],
      instructions: [{ programId: VOTE_PROGRAM, accounts: [NEW_VOTE, 'SysvarRent111111111111111111111111111111111', IDENTITY], data: '1111', innerInstructions: [] }],
    } as unknown as EnhancedTransaction;
    const legs = normalizeTransaction(tx, { wallet: IDENTITY });
    expect(detectVoteWithdrawals(legs, new Map([[tx.signature, tx]])).has(tx.signature)).toBe(false);
  });
});
