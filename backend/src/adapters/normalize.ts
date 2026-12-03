import bs58 from 'bs58';
import {
  SOL_DECIMALS,
  SOL_MINT_NORMALIZED,
  WSOL_MINT,
  type EnhancedTransaction,
  type TokenBalanceChange,
  type TransferDirection,
  type WalletTransfer,
} from './helius-types.js';

export interface NormalizeOptions {
  /** Wallet to compute transfers for. */
  wallet: string;
  /** Optional symbol resolver (mint → symbol). Returns null if unknown. */
  resolveSymbol?: (mint: string) => string | null;
  /**
   * Mode of normalization:
   *  - 'leg' (default) — emit one row per actual transfer leg (matches Solscan UX);
   *    correctly handles complex programs where accountData netting is misleading.
   *  - 'netted' — aggregate by mint via accountData; collapses swap multi-hops.
   */
  mode?: 'leg' | 'netted';
}

/**
 * Normalize a single Helius EnhancedTransaction into 0..N WalletTransfer rows
 * from the perspective of `wallet`. Output is compatible with Helius Wallet API
 * format. Failed transactions emit nothing.
 */
export function normalizeTransaction(
  tx: EnhancedTransaction,
  opts: NormalizeOptions,
): WalletTransfer[] {
  // Failed tx — only the fee row remains.
  if (tx.transactionError) return synthesiseFeeRow(tx, opts);

  const mode = opts.mode ?? 'leg';
  const rows = mode === 'netted' ? normalizeNetted(tx, opts) : normalizeLeg(tx, opts);

  // Sponsored / contract-interaction tx: wallet was the fee payer but no
  // value movement landed on it. Surface the fee burn as a single FEE row so
  // the ledger reflects that the wallet did spend SOL on this slot.
  // For ordinary transfers the fee is implicitly captured by the SOL leg —
  // we DON'T add a separate FEE row to avoid duplicating it next to every
  // TRANSFER / SWAP / UNSTAKE_SOL row.
  if (rows.length === 0) return synthesiseFeeRow(tx, opts);

  return rows;
}

/**
 * Map known Helius `tx.source` strings to their canonical on-chain
 * program IDs. Helius returns user-facing names (e.g. "SYSTEM_PROGRAM",
 * "ASSOCIATED_TOKEN_PROGRAM", "JUPITER") which are NOT valid base58
 * pubkeys — storing them in `from_address` / `to_address` produces
 * broken explorer links downstream. We translate the system-level ones
 * here; for app sources without a single canonical program ID
 * (JUPITER / TITAN / MAGIC_EDEN — these are aggregators, the real
 * counterparty is one of many program PDAs), we return empty string so
 * the frontend renders a plain "—".
 */
const HELIUS_SOURCE_PROGRAM_ID: Readonly<Record<string, string>> = {
  SYSTEM_PROGRAM: '11111111111111111111111111111111',
  TOKEN_PROGRAM: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
  TOKEN_2022_PROGRAM: 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb',
  ASSOCIATED_TOKEN_PROGRAM: 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL',
  STAKE_PROGRAM: 'Stake11111111111111111111111111111111111111',
  VOTE_PROGRAM: 'Vote111111111111111111111111111111111111111',
  COMPUTE_BUDGET: 'ComputeBudget111111111111111111111111111111',
  MEMO_PROGRAM: 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr',
};

/** Counterparty fallback when Helius doesn't surface a real user account.
 *  Translates known sources to program IDs; returns empty for unknown
 *  (aggregator names like JUPITER/TITAN — keeps explorer links from
 *  pointing at made-up "addresses"). */
function counterpartyFallback(source: string | undefined | null): string {
  if (!source) return '';
  return HELIUS_SOURCE_PROGRAM_ID[source] ?? '';
}

/**
 * Emit a single FEE row for `wallet` if it was the feePayer of `tx` and a
 * fee was actually charged. Called from normalizeTransaction for every
 * leg-mode transaction so the ledger shows network spend on every slot.
 */
function synthesiseFeeRow(
  tx: EnhancedTransaction,
  opts: NormalizeOptions,
): WalletTransfer[] {
  if (tx.feePayer !== opts.wallet) return [];
  if (!tx.fee || tx.fee <= 0) return [];
  const symFor = opts.resolveSymbol ?? (() => null);
  return [
    makeRow(
      tx,
      BigInt(tx.fee),
      'out',
      SOL_MINT_NORMALIZED,
      SOL_DECIMALS,
      symFor(SOL_MINT_NORMALIZED) ?? 'SOL',
      counterpartyFallback(tx.source) || HELIUS_SOURCE_PROGRAM_ID['SYSTEM_PROGRAM']!,
      'FEE',
    ),
  ];
}

/** Bulk variant. */
export function normalizeTransactions(
  txs: EnhancedTransaction[],
  opts: NormalizeOptions,
): WalletTransfer[] {
  const all: WalletTransfer[] = [];
  for (const tx of txs) {
    // Never let one crafted/malformed tx (e.g. absurd decimals or a non-integer
    // BigInt input) abort the whole sync — that would stall the cursor and make
    // every subsequent sync re-fetch and re-crash on it. Skip the offending
    // signature; it produces no legs, so it's naturally treated as dropped.
    try {
      all.push(...normalizeTransaction(tx, opts));
    } catch (err) {
      console.error(`[normalize] skipped signature ${tx.signature}: ${String(err)}`);
    }
  }
  return all;
}

/**
 * Helius sometimes labels swaps as INITIALIZE_ACCOUNT or CREATE_ACCOUNT
 * because the dominant top-level instruction is the ATA program creating
 * the destination token account in the same tx as the swap (Jupiter,
 * Raydium, etc. routinely bundle the two). Structurally these still look
 * like swaps: the wallet has both an OUT leg in one mint and an IN leg
 * in another mint, both with non-zero amounts, in the same signature.
 *
 * Returns the set of signatures that should be re-tagged as SWAP. Caller
 * decides how to apply (forcedType at insert time, or UPDATE in place).
 */
export function detectSwapMisclassifications(
  legs: WalletTransfer[],
  typeBySig: Map<string, string>,
): Set<string> {
  const REPROMOTABLE = new Set(['INITIALIZE_ACCOUNT', 'CREATE_ACCOUNT']);
  const bySig = new Map<string, WalletTransfer[]>();
  for (const l of legs) {
    const arr = bySig.get(l.signature);
    if (arr) arr.push(l); else bySig.set(l.signature, [l]);
  }
  const out = new Set<string>();
  // A bare INITIALIZE_ACCOUNT deposit pays ATA rent (~0.00203928 SOL) as its only
  // SOL out-leg, while the deposited token lands as an in-leg. That is NOT a swap:
  // the wallet gave up nothing but rent. Exclude system rent-dust SOL legs from
  // the swap-side check so mint-into-fresh-ATA deposits aren't force-typed SWAP.
  const SYSTEM_DUST_LAMPORTS_MAX = 5_000_000n;
  const isRentDust = (l: WalletTransfer): boolean => {
    if (l.mint !== SOL_MINT_NORMALIZED) return false;
    try { return BigInt(l.amountRaw) <= SYSTEM_DUST_LAMPORTS_MAX; } catch { return false; }
  };
  for (const [sig, group] of bySig) {
    const txType = typeBySig.get(sig);
    if (!txType || !REPROMOTABLE.has(txType)) continue;
    const inMints = new Set(group.filter((l) => l.direction === 'in' && l.amount > 0 && !isRentDust(l)).map((l) => l.mint));
    const outMints = new Set(group.filter((l) => l.direction === 'out' && l.amount > 0 && !isRentDust(l)).map((l) => l.mint));
    // A swap from the wallet's perspective requires BOTH an in-leg and an
    // out-leg. Without the size>0 guard, any one-sided receipt from a
    // Jupiter Limit Order / DCA keeper landed in the wallet would
    // trivially satisfy the asymmetric-mint check (its mint isn't in the
    // empty outMints set) and get force-typed SWAP — even though no
    // outgoing leg from the wallet ever existed.
    if (inMints.size === 0 || outMints.size === 0) continue;
    let swap = false;
    for (const m of inMints) if (!outMints.has(m)) { swap = true; break; }
    if (!swap) for (const m of outMints) if (!inMints.has(m)) { swap = true; break; }
    if (swap) out.add(sig);
  }
  return out;
}

/** SPL Stake Pool program — the withdraw instruction Helius mistypes as APPROVE. */
const STAKE_POOL_PROGRAM_ID = 'SPoo1Ku8WFXoNDMHPsrGSTSG1Y47rzgn41SLUNakuHy';
/** Vote program — a `Withdraw` pulls SOL to the withdraw-authority wallet. */
const VOTE_PROGRAM_ID = 'Vote111111111111111111111111111111111111111';
/** Validator security-bond program (on-chain IDL name "jbond"). */
const VALIDATOR_BOND_PROGRAM_ID = 'BondQ7KqZreTcW2UbeTNDcLCJQ3aXAtLn2Fm6ftaJDU';

const VOTE_WITHDRAW_IX = 3;

/** Top-level Vote-program `Withdraw` instructions; accounts are [vote, recipient, authority]. */
export function voteWithdrawIxs(tx: EnhancedTransaction): Array<{ vote: string; recipient: string }> {
  const out: Array<{ vote: string; recipient: string }> = [];
  for (const ix of tx.instructions ?? []) {
    if (ix.programId !== VOTE_PROGRAM_ID || !ix.data) continue;
    let bytes: Uint8Array;
    try {
      bytes = bs58.decode(ix.data);
    } catch {
      continue;
    }
    if (bytes.length < 4 || new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, true) !== VOTE_WITHDRAW_IX) continue;
    const [vote, recipient] = ix.accounts;
    if (vote && recipient) out.push({ vote, recipient });
  }
  return out;
}

/** The other side of a vote Withdraw the wallet is part of, or null. */
function voteWithdrawCounterparty(tx: EnhancedTransaction, wallet: string): string | null {
  for (const w of voteWithdrawIxs(tx)) {
    if (w.vote === wallet) return w.recipient;
    if (w.recipient === wallet) return w.vote;
  }
  return null;
}

/** Collect top-level + inner instruction program IDs for a tx. */
function collectProgramIds(tx: EnhancedTransaction): Set<string> {
  const out = new Set<string>();
  for (const ix of tx.instructions ?? []) {
    if (ix.programId) out.add(ix.programId);
    for (const inner of ix.innerInstructions ?? []) {
      if (inner.programId) out.add(inner.programId);
    }
  }
  return out;
}

/**
 * Net SOL delta per signature from the EMITTED legs. A withdraw nets positive
 * (SOL arrives); a deposit/stake nets negative. Using the net — not "any
 * in-leg exists" — rejects the dust fee-correction in-leg that
 * synthesizeMissingSolLeg adds to a deposit (feePayer correction is a few
 * thousand lamports IN, but the wallet still net-LOST its principal).
 */
function solNetBySigFromLegs(legs: WalletTransfer[]): Map<string, bigint> {
  const solNetBySig = new Map<string, bigint>();
  for (const l of legs) {
    if (l.mint !== SOL_MINT_NORMALIZED) continue;
    const cur = solNetBySig.get(l.signature) ?? 0n;
    const signed = l.direction === 'in' ? BigInt(l.amountRaw) : -BigInt(l.amountRaw);
    solNetBySig.set(l.signature, cur + signed);
  }
  return solNetBySig;
}

/**
 * Helius labels SPL Stake Pool withdraws (LST redemption, e.g. JSOL → SOL) as
 * APPROVE, but a real SOL inflow lands on the wallet in the same tx — so the
 * "Approve" badge reads as "delegate permission, nothing moved" next to a live
 * +N SOL credit. This detects the genuine ones so sync can re-tag them
 * UNSTAKE_SOL: the tx must (1) touch the SPL Stake Pool program and (2) net the
 * wallet positive SOL. The net-SOL guard separates a withdraw (SOL arrives)
 * from a deposit/stake INTO the pool (SOL leaves), and keeps genuine allowance
 * approves (no stake pool at all) untouched.
 *
 * Returns the set of signatures to re-tag. Caller applies via forcedType.
 */
export function detectStakePoolUnstakes(
  legs: WalletTransfer[],
  txBySig: Map<string, EnhancedTransaction>,
): Set<string> {
  const solNetBySig = solNetBySigFromLegs(legs);
  const out = new Set<string>();
  for (const [sig, tx] of txBySig) {
    if (tx.type !== 'APPROVE') continue;
    if ((solNetBySig.get(sig) ?? 0n) <= 0n) continue;
    if (!collectProgramIds(tx).has(STAKE_POOL_PROGRAM_ID)) continue;
    out.add(sig);
  }
  return out;
}

/**
 * A validator's withdraw-authority wallet pulling SOL out of its vote account
 * (Vote program `Withdraw` — accrued commission/rewards) comes back from Helius
 * as UNKNOWN with no nativeTransfers; the SOL only shows as an accountData
 * delta that synthesizeMissingSolLeg recovers. "Unknown" next to a +N SOL
 * credit is unhelpful. This flags the genuine withdraws so sync can re-tag them
 * VOTE_WITHDRAW: the tx must touch the Vote program AND net the wallet positive
 * SOL. The net-SOL guard keeps plain vote / authorize instructions (no SOL
 * arrives) untouched — no instruction-data decoding needed.
 *
 * Returns the set of signatures to re-tag. Caller applies via forcedType.
 */
export function detectVoteWithdrawals(
  legs: WalletTransfer[],
  txBySig: Map<string, EnhancedTransaction>,
): Set<string> {
  const solNetBySig = solNetBySigFromLegs(legs);
  const out = new Set<string>();
  for (const [sig, tx] of txBySig) {
    const net = solNetBySig.get(sig) ?? 0n;
    // Outflow side (the vote account itself) needs a decoded Withdraw: funding a new vote account also nets negative.
    if (net > 0n ? collectProgramIds(tx).has(VOTE_PROGRAM_ID) : net < 0n && voteWithdrawIxs(tx).length > 0) out.add(sig);
  }
  return out;
}

/**
 * The validator security-bond program (`BondQ7Kq…`, IDL "jbond") isn't a
 * standard SPL instruction, so Helius returns UNKNOWN. Economically these are
 * collateral movements: bond_top_up sends SOL into the ValidatorBond PDA
 * (deposit), bond_withdraw / bond_claim pulls it back (withdraw). This maps
 * each such signature to BOND_DEPOSIT / BOND_WITHDRAW by the wallet's net SOL
 * direction so sync can re-tag them. A zero net (e.g. a config-only bond
 * instruction with no SOL movement) is left unmapped.
 *
 * Returns sig → type. Caller applies via forcedType.
 */
export function detectValidatorBondOps(
  legs: WalletTransfer[],
  txBySig: Map<string, EnhancedTransaction>,
): Map<string, string> {
  const solNetBySig = solNetBySigFromLegs(legs);
  const out = new Map<string, string>();
  for (const [sig, tx] of txBySig) {
    if (!collectProgramIds(tx).has(VALIDATOR_BOND_PROGRAM_ID)) continue;
    const net = solNetBySig.get(sig) ?? 0n;
    if (net < 0n) out.set(sig, 'BOND_DEPOSIT');
    else if (net > 0n) out.set(sig, 'BOND_WITHDRAW');
  }
  return out;
}

// ─── 'leg' mode (default) ───────────────────────────────────────────────────

function normalizeLeg(
  tx: EnhancedTransaction,
  opts: NormalizeOptions,
): WalletTransfer[] {
  const wallet = opts.wallet;
  const out: WalletTransfer[] = [];
  const symFor = opts.resolveSymbol ?? (() => null);
  const decimalsByMint = buildDecimalsMap(tx);

  // Native (SOL) per-leg.
  //
  // Dedup identical (from, to, amount) tuples first: Helius occasionally
  // emits the same nativeTransfer twice in a single tx — observed on
  // Kamino Multiply, where the flash-borrow in-leg surfaces as two
  // identical entries (`FPRR…1kZY → wallet: 871_168_912_743` × 2).
  // Downstream the DB unique key (signature, mint, direction, from, to,
  // amount_raw) folds these on INSERT, so emitting both here serves no
  // purpose AND makes `synthesizeMissingSolLeg` overcount the wallet's
  // SOL inflow — it then "compensates" by inventing a phantom out-leg
  // (the 687 SOL ghost on L2).
  for (const nt of dedupNativeTransfers(tx.nativeTransfers)) {
    if (nt.fromUserAccount === wallet && nt.toUserAccount !== wallet) {
      out.push(makeRow(tx, toBigIntOr(nt.amount, 0n), 'out', SOL_MINT_NORMALIZED, SOL_DECIMALS, 'SOL', nt.toUserAccount));
    } else if (nt.toUserAccount === wallet && nt.fromUserAccount !== wallet) {
      out.push(makeRow(tx, toBigIntOr(nt.amount, 0n), 'in', SOL_MINT_NORMALIZED, SOL_DECIMALS, 'SOL', nt.fromUserAccount));
    }
  }

  // SPL per-leg.
  // Skip true "phantom" tokenTransfers — those where NEITHER endpoint is the
  // wallet (pure routing internals Helius emits for APPROVE / REVOKE /
  // CLOSE_ACCOUNT). When the wallet IS one endpoint and the other side is
  // empty (program-owned account, LST mint, stake-pool ATA), we still emit
  // the leg with `tx.source` as the counterparty fallback — otherwise
  // INITIALIZE_ACCOUNT-style funding (e.g. JSOL minted directly into a
  // freshly-created ATA) gets silently dropped.
  //
  // We do NOT skip tokenTransfers just because tx.type is APPROVE/REVOKE. A
  // genuine Token `Approve` moves no tokens, so Helius emits no tokenTransfer
  // at all — but Helius routinely MISTYPES stake-pool token movements (e.g.
  // JSOL landing on a fee wallet) as APPROVE. A tokenTransfer where the wallet
  // is a real endpoint is always a real movement; the endpoint guard below
  // already drops phantom routing legs. (Blanket-skipping APPROVE silently
  // dropped 19 real JSOL inflows on a fee wallet.)
  const seenTokenLegs = new Set<string>();
  const isApproveLike = tx.type === 'APPROVE' || tx.type === 'REVOKE';
  // Same dedup rationale as nativeTransfers above: identical
  // (from, to, mint, tokenAmount) duplicates from Helius would be
  // squashed by the DB unique key, so emitting both here just biases
  // the SWAP reconcile / synthesize passes that count emitted legs.
  for (const tt of dedupTokenTransfers(tx.tokenTransfers)) {
    const walletIsFrom = tt.fromUserAccount === wallet;
    const walletIsTo = tt.toUserAccount === wallet;
    if (!walletIsFrom && !walletIsTo) continue;
    if (walletIsFrom && walletIsTo) continue;
    const decimals = decimalsByMint.get(tt.mint) ?? 0;
    const raw = humanToRaw(tt.tokenAmount, decimals);
    if (walletIsFrom) {
      const cp = tt.toUserAccount || counterpartyFallback(tx.source);
      out.push(makeRow(tx, raw, 'out', tt.mint, decimals, symFor(tt.mint), cp));
      seenTokenLegs.add(legKey(wallet, cp, tt.mint));
    } else {
      const cp = tt.fromUserAccount || counterpartyFallback(tx.source);
      out.push(makeRow(tx, raw, 'in', tt.mint, decimals, symFor(tt.mint), cp));
      seenTokenLegs.add(legKey(cp, wallet, tt.mint));
    }
  }

  // Hidden token movements: when top-level tokenTransfers is empty but
  // accountData shows a transfer involving `wallet` (e.g., INITIALIZE_ACCOUNT
  // creates an ATA + funds it without populating tokenTransfers).
  // Synthesize per-leg rows by pairing opposite-sign tokenBalanceChanges of the
  // same mint where `wallet` is on one side.
  //
  // Skip APPROVE / REVOKE — these are delegate-authority snapshots, not real
  // transfers (handled above via main loop too).
  for (const synth of isApproveLike ? [] : synthesizeHiddenTokenTransfers(tx, wallet)) {
    if (seenTokenLegs.has(legKey(synth.from, synth.to, synth.mint))) continue;
    const direction: TransferDirection = synth.from === wallet ? 'out' : 'in';
    const counterparty = direction === 'out' ? synth.to : synth.from;
    out.push(makeRow(tx, synth.raw, direction, synth.mint, synth.decimals, symFor(synth.mint), counterparty));
  }

  // Hidden native SOL movements: accountData.nativeBalanceChange is the
  // canonical wallet-level SOL delta. Sometimes Helius reports a non-zero
  // change without a corresponding entry in `nativeTransfers` — observed
  // when the wallet redeems an LST (e.g., JSOL → SOL via stake-pool
  // withdraw, which Helius mistypes as APPROVE / SOLANA_PROGRAM_LIBRARY).
  // The redeemed SOL appears "out of thin air" with no top-level System
  // Program transfer. Synthesize a SOL leg for whatever the emitted legs
  // didn't already cover. This guarantees Σ(emitted SOL legs) matches
  // accountData truth, which the drift detector (and the user) expects.
  synthesizeMissingSolLeg(out, tx, wallet);

  // For SWAP transactions, reconcile leg-rows against the wallet's actual
  // balance delta in accountData. Jupiter often emits intermediate wSOL/USDT
  // hops in tokenTransfers that the wallet never owned (the route runs through
  // its program vaults). accountData.tokenBalanceChanges for the wallet is the
  // single source of truth: if the wallet's net delta for a mint is zero, the
  // mint was a transit asset and all its legs must be dropped.
  if (tx.type === 'SWAP') return reconcileSwapByAccountData(out, tx, wallet);

  return collapseSolWsol(out);
}

// ─── 'netted' mode ──────────────────────────────────────────────────────────

function normalizeNetted(
  tx: EnhancedTransaction,
  opts: NormalizeOptions,
): WalletTransfer[] {
  const wallet = opts.wallet;
  const symFor = opts.resolveSymbol ?? (() => null);

  // SOL net (subtract fee if wallet is feePayer to expose pure transfer amount)
  let solNet = 0n;
  for (const ad of tx.accountData) {
    if (ad.account === wallet) solNet += BigInt(ad.nativeBalanceChange);
  }
  if (tx.feePayer === wallet) solNet += BigInt(tx.fee);

  // Token nets per mint
  const tokenNets = new Map<string, { raw: bigint; decimals: number }>();
  for (const ad of tx.accountData) {
    for (const tbc of ad.tokenBalanceChanges) {
      if (tbc.userAccount !== wallet) continue;
      const prev = tokenNets.get(tbc.mint);
      const delta = BigInt(tbc.rawTokenAmount.tokenAmount);
      if (prev) prev.raw += delta;
      else tokenNets.set(tbc.mint, { raw: delta, decimals: clampDecimals(tbc.rawTokenAmount.decimals) });
    }
  }

  const out: WalletTransfer[] = [];
  if (solNet !== 0n) {
    const cp = pickCounterparty(tx, wallet, SOL_MINT_NORMALIZED);
    out.push(makeRow(tx, abs(solNet), solNet > 0n ? 'in' : 'out', SOL_MINT_NORMALIZED, SOL_DECIMALS, 'SOL', cp));
  }
  for (const [mint, net] of tokenNets) {
    if (net.raw === 0n) continue;
    const cp = pickCounterparty(tx, wallet, mint);
    out.push(makeRow(tx, abs(net.raw), net.raw > 0n ? 'in' : 'out', mint, net.decimals, symFor(mint), cp));
  }
  return collapseSolWsol(out);
}

/**
 * Collapse wrap/unwrap pairs within a single transaction.
 * If the wallet has equal-and-opposite SOL/wSOL movements (e.g. −X SOL + +X wSOL = wrap;
 * +X SOL + −X wSOL = unwrap), drop both rows: economically the wallet's SOL value did
 * not change, only the representation. Prevents double-counting in swap totals where
 * Jupiter wraps SOL into wSOL on the way through a pool.
 */
/**
 * Reconcile SWAP leg-rows with the wallet's *actual* balance changes from
 * accountData. Mints whose net delta on the wallet is zero are treated as
 * transit (dropped). Mints with a non-zero net keep their legs unchanged.
 *
 * Why this is correct:
 *   accountData[wallet].tokenBalanceChanges captures the canonical pre/post
 *   balance diff for the wallet. Anything that flows through but never lands
 *   on the wallet's owned ATAs (Jupiter program vaults, intermediate hop pools)
 *   has delta=0 and is therefore not a real wallet movement.
 */
function reconcileSwapByAccountData(
  rows: WalletTransfer[],
  tx: EnhancedTransaction,
  wallet: string,
): WalletTransfer[] {
  // Build wallet's net delta per mint
  const netByMint = new Map<string, bigint>();

  // Native SOL (excluding fee burn so we expose the actual movement)
  let solNet = 0n;
  for (const ad of tx.accountData) {
    if (ad.account === wallet) solNet += BigInt(ad.nativeBalanceChange);
  }
  if (tx.feePayer === wallet) solNet += BigInt(tx.fee);
  if (solNet !== 0n) netByMint.set(SOL_MINT_NORMALIZED, solNet);

  // SPL: every tokenBalanceChange whose userAccount is the wallet
  for (const ad of tx.accountData) {
    for (const tbc of ad.tokenBalanceChanges) {
      if (tbc.userAccount !== wallet) continue;
      const cur = netByMint.get(tbc.mint) ?? 0n;
      netByMint.set(tbc.mint, cur + BigInt(tbc.rawTokenAmount.tokenAmount));
    }
  }

  // Drop leg-rows whose mint has net delta = 0 (transit) or absent.
  return rows.filter((r) => {
    const net = netByMint.get(r.mint);
    return net !== undefined && net !== 0n;
  });
}

// Allow this many lamports of difference between paired SOL/wSOL legs.
// 1e7 lamports = 0.01 SOL covers the typical ATA rent (~0.00204 SOL) and
// micro fees that turn a clean wrap into "199.998 SOL ↔ 200 wSOL".
const WRAP_TOLERANCE_LAMPORTS = 10_000_000n;

function collapseSolWsol(rows: WalletTransfer[]): WalletTransfer[] {
  const isSolish = (m: string) => m === SOL_MINT_NORMALIZED || m === WSOL_MINT;
  const remove = new Set<number>();
  for (let i = 0; i < rows.length; i++) {
    if (remove.has(i)) continue;
    const a = rows[i]!;
    if (!isSolish(a.mint)) continue;
    const otherMint = a.mint === SOL_MINT_NORMALIZED ? WSOL_MINT : SOL_MINT_NORMALIZED;
    const oppDir: TransferDirection = a.direction === 'in' ? 'out' : 'in';
    const aRaw = BigInt(a.amountRaw);
    let bestJ = -1;
    let bestDelta = WRAP_TOLERANCE_LAMPORTS + 1n;
    for (let j = i + 1; j < rows.length; j++) {
      if (remove.has(j)) continue;
      const b = rows[j]!;
      if (b.signature !== a.signature) continue;
      if (b.mint !== otherMint) continue;
      if (b.direction !== oppDir) continue;
      const bRaw = BigInt(b.amountRaw);
      const delta = aRaw > bRaw ? aRaw - bRaw : bRaw - aRaw;
      if (delta <= WRAP_TOLERANCE_LAMPORTS && delta < bestDelta) {
        bestJ = j;
        bestDelta = delta;
      }
    }
    if (bestJ >= 0) {
      remove.add(i);
      remove.add(bestJ);
    }
  }
  if (remove.size === 0) return rows;
  return rows.filter((_, idx) => !remove.has(idx));
}

// ─── helpers ────────────────────────────────────────────────────────────────

function dedupNativeTransfers<T extends { fromUserAccount: string; toUserAccount: string; amount: number }>(
  legs: readonly T[],
): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const l of legs) {
    const key = `${l.fromUserAccount}|${l.toUserAccount}|${l.amount}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(l);
  }
  return out;
}

function dedupTokenTransfers<T extends {
  fromUserAccount: string;
  toUserAccount: string;
  mint: string;
  tokenAmount: number;
}>(legs: readonly T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const l of legs) {
    const key = `${l.fromUserAccount}|${l.toUserAccount}|${l.mint}|${l.tokenAmount}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(l);
  }
  return out;
}

function buildDecimalsMap(tx: EnhancedTransaction): Map<string, number> {
  const m = new Map<string, number>();
  for (const ad of tx.accountData) {
    for (const tbc of ad.tokenBalanceChanges) {
      if (!m.has(tbc.mint)) m.set(tbc.mint, clampDecimals(tbc.rawTokenAmount.decimals));
    }
  }
  return m;
}

function legKey(from: string, to: string, mint: string): string {
  return `${from}::${to}::${mint}`;
}

interface HiddenLeg {
  from: string;
  to: string;
  mint: string;
  raw: bigint;
  decimals: number;
}

/**
 * Push an extra SOL leg if the wallet's emitted SOL movement doesn't
 * match `accountData.nativeBalanceChange` (corrected for the network fee
 * the feePayer paid — fee is a tx-level cost, not a transfer movement).
 *
 * Mutates `out` in place. No-op when emitted legs already net out to the
 * accountData truth, which is the normal case for plain TRANSFER / SWAP.
 *
 * Counterparty for the synthetic leg is `tx.source` — we don't know the
 * underlying program's PDA, but the source ("STAKE_POOL", "MARGINFI",
 * "SOLANA_PROGRAM_LIBRARY", …) is informative enough for the UI label.
 */
function synthesizeMissingSolLeg(
  out: WalletTransfer[],
  tx: EnhancedTransaction,
  wallet: string,
): void {
  const ad = tx.accountData.find((a) => a.account === wallet);
  if (!ad) return;

  let onchainNet = BigInt(ad.nativeBalanceChange);
  if (tx.feePayer === wallet) onchainNet += BigInt(tx.fee);

  let emittedNet = 0n;
  for (const r of out) {
    if (r.mint !== SOL_MINT_NORMALIZED) continue;
    emittedNet += r.direction === 'in' ? BigInt(r.amountRaw) : -BigInt(r.amountRaw);
  }

  const missing = onchainNet - emittedNet;
  if (missing === 0n) return;

  const direction: TransferDirection = missing > 0n ? 'in' : 'out';
  const raw = missing > 0n ? missing : -missing;
  out.push(
    makeRow(tx, raw, direction, SOL_MINT_NORMALIZED, SOL_DECIMALS, 'SOL', voteWithdrawCounterparty(tx, wallet) ?? counterpartyFallback(tx.source)),
  );
}

/**
 * Pair opposite-sign tokenBalanceChanges in accountData to surface transfers
 * that aren't represented in top-level tokenTransfers. Required for special
 * cases like INITIALIZE_ACCOUNT, where Helius records the token movement only
 * in accountData.
 */
function synthesizeHiddenTokenTransfers(
  tx: EnhancedTransaction,
  wallet: string,
): HiddenLeg[] {
  // Group by mint
  const byMint = new Map<string, TokenBalanceChange[]>();
  for (const ad of tx.accountData) {
    for (const tbc of ad.tokenBalanceChanges) {
      const arr = byMint.get(tbc.mint) ?? [];
      arr.push(tbc);
      byMint.set(tbc.mint, arr);
    }
  }

  const out: HiddenLeg[] = [];
  for (const [mint, changes] of byMint) {
    const involving = changes.filter((c) => c.userAccount === wallet);
    if (involving.length === 0) continue;

    // Skip mints that already have a top-level tokenTransfer (those are handled in 'leg' main loop)
    if (tx.tokenTransfers.some((t) => t.mint === mint)) continue;

    const negs = changes.filter((c) => BigInt(c.rawTokenAmount.tokenAmount) < 0n);
    const poss = changes.filter((c) => BigInt(c.rawTokenAmount.tokenAmount) > 0n);

    for (const n of negs) {
      const matching = poss.find(
        (p) => BigInt(p.rawTokenAmount.tokenAmount) === -BigInt(n.rawTokenAmount.tokenAmount),
      );
      if (!matching) continue;
      out.push({
        from: n.userAccount,
        to: matching.userAccount,
        mint,
        raw: -BigInt(n.rawTokenAmount.tokenAmount),
        decimals: clampDecimals(n.rawTokenAmount.decimals),
      });
    }
  }
  return out;
}

function pickCounterparty(
  tx: EnhancedTransaction,
  wallet: string,
  mint: string,
): string {
  if (mint === SOL_MINT_NORMALIZED) {
    let best: { other: string; amount: number } | null = null;
    for (const t of tx.nativeTransfers) {
      if (t.fromUserAccount === wallet && t.toUserAccount !== wallet) {
        if (!best || t.amount > best.amount) best = { other: t.toUserAccount, amount: t.amount };
      } else if (t.toUserAccount === wallet && t.fromUserAccount !== wallet) {
        if (!best || t.amount > best.amount) best = { other: t.fromUserAccount, amount: t.amount };
      }
    }
    return best?.other ?? counterpartyFallback(tx.source);
  }
  let best: { other: string; amount: number } | null = null;
  for (const t of tx.tokenTransfers) {
    if (t.mint !== mint) continue;
    if (t.fromUserAccount === wallet && t.toUserAccount !== wallet) {
      if (!best || t.tokenAmount > best.amount) best = { other: t.toUserAccount, amount: t.tokenAmount };
    } else if (t.toUserAccount === wallet && t.fromUserAccount !== wallet) {
      if (!best || t.tokenAmount > best.amount) best = { other: t.fromUserAccount, amount: t.tokenAmount };
    }
  }
  return best?.other ?? counterpartyFallback(tx.source);
}

function makeRow(
  tx: EnhancedTransaction,
  rawPositive: bigint,
  direction: TransferDirection,
  mint: string,
  decimals: number,
  symbol: string | null,
  counterparty: string,
  forcedType?: string,
): WalletTransfer {
  const row: WalletTransfer = {
    signature: tx.signature,
    timestamp: tx.timestamp,
    direction,
    counterparty,
    mint,
    symbol,
    amount: rawToHuman(rawPositive, decimals),
    amountRaw: rawPositive.toString(),
    decimals,
  };
  if (forcedType) row.forcedType = forcedType;
  return row;
}

function abs(x: bigint): bigint {
  return x < 0n ? -x : x;
}

function rawToHuman(raw: bigint, decimals: number): number {
  if (decimals === 0) return Number(raw);
  const s = raw.toString().padStart(decimals + 1, '0');
  const i = s.length - decimals;
  const whole = s.slice(0, i);
  const frac = s.slice(i).replace(/0+$/, '');
  return Number(frac ? `${whole}.${frac}` : whole);
}

// SPL mint decimals is an on-chain u8 (0-255); no real token exceeds ~18.
// Anything larger is malformed or hostile and, reaching toFixed()/padStart,
// would throw and abort the entire wallet sync (cursor never advances → the
// crafted tx is re-fetched and re-crashes forever). Clamp to a safe ceiling.
const MAX_DECIMALS = 24;
function clampDecimals(d: number): number {
  if (!Number.isInteger(d) || d < 0) return 0;
  return d > MAX_DECIMALS ? MAX_DECIMALS : d;
}

// Helius amounts are integers, but a crafted response can carry a float / NaN /
// scientific-notation string that makes BigInt() throw. Never let one leg's bad
// value crash the sync — fall back rather than throw.
function toBigIntOr(value: number | string, fallback: bigint): bigint {
  try {
    return typeof value === 'number' ? BigInt(Math.trunc(value)) : BigInt(value);
  } catch {
    return fallback;
  }
}

function humanToRaw(amount: number, decimals: number): bigint {
  if (!Number.isFinite(amount)) return 0n;
  const d = clampDecimals(decimals);
  if (d === 0) return BigInt(Math.round(amount));
  // toFixed avoids scientific notation (e.g. 3e-9), which breaks split('.').
  // Helius always emits non-negative tokenAmount.
  const fixed = amount.toFixed(d);
  const [whole, frac = ''] = fixed.split('.');
  const fracPadded = (frac + '0'.repeat(d)).slice(0, d);
  return BigInt((whole ?? '0') + fracPadded);
}

export const _internals = { rawToHuman, humanToRaw, synthesizeHiddenTokenTransfers };
