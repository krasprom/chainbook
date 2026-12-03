// Helius API types — derived from official OpenAPI spec.
// https://www.helius.dev/docs/api-reference/enhanced-transactions/gettransactionsbyaddress

// ─── Canonical transfer-row (our own internal shape produced by normalize.ts) ──
// Name historically matched Helius's Wallet API `/v1/wallet/.../transfers`
// response, but we never use that endpoint — sync pulls Enhanced API
// transactions and emits these directly via normalize.ts.

export type TransferDirection = 'in' | 'out';

export interface WalletTransfer {
  signature: string;
  timestamp: number;
  direction: TransferDirection;
  counterparty: string;
  mint: string;
  symbol: string | null;
  amount: number;
  amountRaw: string;
  decimals: number;
  /**
   * Optional override for the persisted transfer.type. The normalizer sets
   * forcedType='FEE' on synthesised FEE-only rows (failed txs / sponsored
   * tx where the wallet only paid the network fee). When unset, sync.ts
   * falls back to tx.type.
   */
  forcedType?: string;
}

// ─── Enhanced Transactions API ──────────────────────────────────────────────

export interface NativeTransfer {
  fromUserAccount: string;
  toUserAccount: string;
  amount: number; // lamports
}

export interface TokenTransfer {
  fromUserAccount: string;
  toUserAccount: string;
  fromTokenAccount: string;
  toTokenAccount: string;
  tokenAmount: number;
  mint: string;
}

export interface RawTokenAmount {
  tokenAmount: string; // signed integer string
  decimals: number;
}

export interface TokenBalanceChange {
  userAccount: string;
  tokenAccount: string;
  mint: string;
  rawTokenAmount: RawTokenAmount;
}

export interface AccountData {
  account: string;
  nativeBalanceChange: number;
  tokenBalanceChanges: TokenBalanceChange[];
}

export interface InnerInstruction {
  accounts: string[];
  data: string;
  programId: string;
}

export interface Instruction {
  accounts: string[];
  data: string;
  programId: string;
  innerInstructions: InnerInstruction[];
}

export interface NativeBalanceChange {
  account: string;
  amount: string; // string per OpenAPI
}

export interface ProgramInfo {
  source: string;
  account: string;
  programName: string;
  instructionName: string;
}

export interface InnerSwap {
  tokenInputs: TokenTransfer[];
  tokenOutputs: TokenTransfer[];
  tokenFees: TokenTransfer[];
  nativeFees: NativeTransfer[];
  programInfo: ProgramInfo;
}

export interface SwapEvent {
  nativeInput?: NativeBalanceChange;
  nativeOutput?: NativeBalanceChange;
  tokenInputs: TokenBalanceChange[];
  tokenOutputs: TokenBalanceChange[];
  tokenFees: TokenBalanceChange[];
  nativeFees: NativeBalanceChange[];
  innerSwaps: InnerSwap[];
}

export interface TransactionEvents {
  swap?: SwapEvent;
  // nft, compressed, etc. — not used by the transfer normalizer, kept loose
  [k: string]: unknown;
}

export interface EnhancedTransaction {
  description: string;
  type: string; // TransactionType enum (700+ values) — kept as string
  source: string; // TransactionSource enum
  fee: number;
  feePayer: string;
  signature: string;
  slot: number;
  timestamp: number;
  nativeTransfers: NativeTransfer[];
  tokenTransfers: TokenTransfer[];
  accountData: AccountData[];
  transactionError: { error: string } | null;
  instructions: Instruction[];
  events: TransactionEvents;
}

// ─── Constants ──────────────────────────────────────────────────────────────

// Helius Wallet API uses a normalized 43-char marker (all 1s after "So") for native SOL,
// distinct from the canonical wSOL SPL mint which ends with "2".
export const SOL_MINT_NORMALIZED = 'So11111111111111111111111111111111111111111';
export const WSOL_MINT = 'So11111111111111111111111111111111111111112';
export const SOL_DECIMALS = 9;
