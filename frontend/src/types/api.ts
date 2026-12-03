/** Public API contract types — kept in sync with backend/src/types/index.ts. */

export type Blockchain = 'solana';
export type TransferDirection = 'in' | 'out';
export type TreeType = 'balance_sheet' | 'custom';
export type SyncStatus = 'synced' | 'syncing' | 'error';

export interface UserPublic {
  id: string;
  features?: string[];
  email: string;
  name: string;
  language: string;
  country: string | null;
  timezone: string | null;
  time_format: string | null;
  avatar_url: string | null;
}

export interface AuthResponse {
  token: string;
  user: UserPublic;
}

export interface Wallet {
  id: string;
  /** 'wallet' for ordinary wallets; validator rows come in vote/identity pairs. */
  kind?: 'wallet' | 'validator_vote' | 'validator_identity';
  validatorId?: string | null;
  address: string;
  label: string;
  color: string;
  blockchain: Blockchain;
  lastSyncedAt: string | null;
  createdAt: string;
  /** Earliest `block_time` across this wallet's stored transfers. Surfaces
   *  ledger coverage in the UI ("Data from …"). Null when never synced
   *  or transfers empty (also null on single-wallet responses that don't
   *  compute the subquery). */
  earliestTransferTime?: string | null;
  /** Total transfer rows stored for this wallet. Used alongside
   *  `earliestTransferTime` to convey ledger depth. */
  transferCount?: number | null;
  /** Company/owner-owned wallet flag. Defaults true (a tracked wallet is
   *  the user's own). Later phases use it for tax self-transfer detection. */
  internal: boolean;
}

export interface WalletDrift {
  walletId: string;
  reconstructedSol: number;
  onchainSol: number;
  driftSol: number;
  hasDrift: boolean;
}

export interface TransferCategory {
  id: string;
  name: string;
  treeName: string;
}

export interface Transfer {
  id: string;
  walletId: string;
  walletLabel: string | null;
  walletColor: string | null;
  /** From the user's Address Book → curated known address → Helius tx.source mapping. Replaces the raw counterparty address in the UI when present. */
  counterpartyLabel: string | null;
  /** Where counterpartyLabel came from. `wallet` = one of the user's own configured accounts (highest priority, self-transfer). `tx_source` is transaction-level (same string on every leg of one signature) — UI hides it on expanded leg rows so the user sees real per-leg counterparty addresses. `identity` is from Helius's address catalog (CEX / protocol / .sol). */
  counterpartyLabelKind: 'wallet' | 'contact' | 'known' | 'identity' | 'tx_source' | null;
  /** First SNS / ANS domain name resolved by Helius for this counterparty (e.g. "vlad.sol"). Null if unknown. */
  counterpartyDomain: string | null;
  /** When counterpartyLabelKind === 'wallet', the account's assigned palette color NAME (e.g. "indigo") — the UI maps it to hex via colorFor() and rings the label in it. Null otherwise. */
  counterpartyColor: string | null;
  signature: string;
  blockTime: string;
  direction: TransferDirection;
  fromAddress: string;
  toAddress: string;
  mint: string;
  symbol: string | null;
  amount: string;
  amountRaw: string;
  decimals: number;
  type: string;
  priceUsd: string | null;
  visible: boolean;
  isManual: boolean;
  isSpam: boolean;
  spamReason: string | null;
  isBlocked: boolean;
  isRentOverhead: boolean;
  /** User-attached free-form note (≤ 500 chars). null = no note. */
  note: string | null;
  blockchain: Blockchain;
  categories: TransferCategory[];
  groupLabel: string | null;
  /** Raw Helius `transaction.source` (e.g. JITO_TIP_PAYMENT); null for manual rows. */
  txSource: string | null;
  /** Solana mainnet epoch of the confirmed slot; null when the row has no slot (manual entries). */
  epoch: number | null;
}

export interface PaginatedTransfers {
  data: Transfer[];
  /** null when the server skipped the COUNT(*) because the client passed
   *  skipCount=1 (paging within an unchanged filter) — the client keeps the
   *  total it already holds. */
  total: number | null;
  page: number;
  limit: number;
  /** Net sum of all matching transfers (across all pages), present only
   *  when the request narrows to a single asset AND a single contact —
   *  the only combination where the sum is meaningful. Sign follows
   *  direction (in=+, out=-). Null otherwise. */
  totals: {
    amount: string;
    valueUsd: number;
    symbol: string | null;
    decimals: number;
  } | null;
}

export interface Contact {
  id: string;
  /** Primary on-chain address — the one the contact was created with. */
  address: string;
  /** Additional addresses bound to the same contact. Same metadata
   *  (label, isBlocked, internal…) applies to every address. */
  additionalAddresses: string[];
  label: string;
  note: string | null;
  internal: boolean;
  isSuspicious: boolean;
  isBlocked: boolean;
  /** Default category for transfers whose counterparty matches one of this
   *  contact's addresses. `null` = no default. */
  categoryId: string | null;
}

export interface CategoryNode {
  id: string;
  name: string;
  parentId: string | null;
  sortOrder: number;
  children: CategoryNode[];
}

export interface CategoryTree {
  id: string;
  name: string;
  treeType: TreeType;
  categories: CategoryNode[];
}

export interface Rule {
  id: string;
  ruleType: string;
  config: Record<string, unknown>;
  enabled: boolean;
}

export interface ApiError {
  error: string;
  details?: unknown;
}

// ─── Dashboard ──────────────────────────────────────────────────────────────

export type DashboardRange = '30D' | '3M' | '9M' | '1Y' | 'ALL';
export type DashboardMetric = 'holdings' | 'netflow';
export type DashboardMode = 'stacked' | 'lines';
export type DashboardGranularity = 'day' | 'week' | 'month';

export type KaminoLendKind =
  | 'klend_supply'
  | 'klend_borrow'
  | 'klend_multiply'
  | 'klend_long'
  | 'klend_short';
export type KaminoPositionKind =
  | KaminoLendKind
  | 'kvault'
  | 'clmm'
  | 'farm_stake';

export type MeteoraPositionKind = 'dlmm' | 'damm_v2' | 'm3m3_stake';

export type JupiterPositionKind =
  | 'perp_long'
  | 'perp_short'
  | 'limit_order'
  | 'dca';

/** Either-protocol position kind. Used by Holding.defiSources where a single
 *  underlying mint may be folded from multiple protocols. `'stake'` is a
 *  native Solana stake account folded into the underlying SOL row. */
export type DefiProtocol = 'kamino' | 'meteora' | 'jupiter' | 'stake';
export type DefiPositionKind =
  | KaminoPositionKind
  | MeteoraPositionKind
  | JupiterPositionKind
  | 'stake_account';

export interface KaminoMeta {
  obligationAddress: string;
  market: string;
  marketName: string | null;
  kind: KaminoLendKind;
  tagLabel: string;
  ltv: number | null;
  liquidationLtv: number | null;
  deposits: Array<{ mint: string; amount: string; usd: number }>;
  borrows: Array<{ mint: string; amount: string; usd: number }>;
}

export interface Holding {
  mint: string;
  symbol: string | null;
  decimals: number;
  balance: string;
  priceUsd: number | null;
  valueUsd: number | null;
  walletIds: string[];
  /** 'ledger' = reconstructed from our transfers; 'onchain' = discovered
   *  via Helius /balances but never seen in transfers (likely an airdrop
   *  or not-yet-synced inflow). */
  source: 'ledger' | 'onchain';
  /** Optional logo URL from Helius for nicer asset selectors. */
  logoUri: string | null;
  /** Mint's USD price 24h ago, via DefiLlama historical. Null when missing. */
  priceUsd24hAgo: number | null;
  /** 24h price change %, computed from priceUsd vs priceUsd24hAgo. */
  delta24hPct: number | null;
  /** USD net flow for this mint over the last 30 days (signed: in − out). */
  netFlow30dUsd: number | null;
  /** Jupiter verified-tokens index status.
   *    - `true`: vetted by Jupiter (well-known, has liquidity, has holders).
   *    - `false`: absent from Jupiter index — likely scam / airdrop dust /
   *      brand-new low-volume mint. UI renders ⚠ + link to
   *      `verified.jup.ag/dashboard/<mint>` for self-investigation.
   *    - `null` / undefined: not yet checked, or synthetic mint
   *      (`__kamino__:` / `__jupiter__:`) where the check doesn't apply. */
  isJupiterVerified?: boolean | null;
  /** DeFi positions contributing to this Holding's value. Populated by the
   *  Kamino and Meteora integrations; multiple entries possible when
   *  several positions share an underlying mint. Each row's USD is already
   *  included in Holding.valueUsd. */
  defiSources?: Array<{
    protocol: DefiProtocol;
    kind: DefiPositionKind;
    valueUsd: number;
    walletId: string;
    /** Native-unit amount of THIS mint inside the position. */
    nativeAmount: number;
    /** Human-readable identifier of the position (vault label, market
     *  name, DEX+strategy, farm address, lbPair, etc). */
    label: string;
  }>;
  /** When `mint` starts with `__kamino__:`, this row represents a Kamino
   *  obligation (multiply / long / short / borrow) whose net value cannot
   *  be cleanly attributed to a single underlying. Frontend renders these
   *  rows specially and excludes them from real-asset selectors. */
  kaminoMeta?: KaminoMeta;
}

/** Synthetic mint prefix used by the backend for Kamino obligations whose
 *  net value can't be folded into a single underlying mint. Frontend uses
 *  this to filter Kamino-only rows out of asset selectors. */
export const KAMINO_SYNTHETIC_MINT_PREFIX = '__kamino__:';
export function isKaminoSyntheticMint(mint: string): boolean {
  return mint.startsWith(KAMINO_SYNTHETIC_MINT_PREFIX);
}

/** Synthetic mint prefix for Jupiter perp positions. Same filter convention
 *  as Kamino's — these rows are excluded from real-asset selectors. */
export const JUPITER_SYNTHETIC_MINT_PREFIX = '__jupiter__:';
export function isJupiterSyntheticMint(mint: string): boolean {
  return mint.startsWith(JUPITER_SYNTHETIC_MINT_PREFIX);
}

export interface HoldingsResponse {
  holdings: Holding[];
  totals: { totalUsd: number; holdingsCount: number };
  priceErrors: string[];
  pricedAt: string;
  /** Mints transacted by the user but with current balance ≤ 0. Used to
   *  populate the AssetSelect 'Historical' group. */
  historicalMints: { mint: string; symbol: string | null }[];
}

export interface SnapshotHolding {
  mint: string;
  symbol: string | null;
  decimals: number;
  /** Native units, string-precision (matches backend). */
  balance: string;
  priceUsd: number | null;
  valueUsd: number | null;
  walletIds: string[];
}

export interface SnapshotResponse {
  /** YYYY-MM-DD UTC. */
  date: string;
  walletIds: string[] | null;
  holdings: SnapshotHolding[];
  totals: { totalUsd: number; holdingsCount: number };
  asOf: string;
  /** Documented limitations of reconstruction-only snapshots. */
  caveats: string[];
}

export interface TimeseriesPoint {
  t: string;
  units: string;
  usd: number | null;
  /** Solana mainnet epoch range covered by transfers in this bucket, or null
   *  if no transfer in the bucket carries a slot field in rawData. */
  epochs: { from: number; to: number } | null;
}

export interface TimeseriesSeries {
  mint: string;
  symbol: string | null;
  points: TimeseriesPoint[];
}

export interface TimeseriesResponse {
  metric: DashboardMetric;
  granularity: DashboardGranularity;
  range: { from: string; to: string };
  series: TimeseriesSeries[];
  totals: { startUsd: number; endUsd: number; deltaUsd: number; deltaPct: number };
}

export type StakeState = 'active' | 'activating' | 'deactivating' | 'inactive' | 'undelegated';

export interface StakeAccountSummary {
  pubkey: string;
  walletId: string;
  walletAddress: string;
  voter: string | null;
  stakeSol: number;
  totalSol: number;
  activationEpoch: number | null;
  deactivationEpoch: number | null;
  state: StakeState;
}

export interface StakeResponse {
  accounts: StakeAccountSummary[];
  totals: {
    activeSol: number;
    activatingSol: number;
    deactivatingSol: number;
    inactiveSol: number;
    undelegatedSol: number;
  };
  byValidator: { voter: string; stakeSol: number }[];
}

export interface CounterpartyRow {
  address: string;
  label: string | null;
  labelKind: 'contact' | 'known' | 'identity' | null;
  domain: string | null;
  inflowUsd: number;
  outflowUsd: number;
  netUsd: number;
  txCount: number;
  legCount: number;
  lastSeen: string;
}

export interface CounterpartiesResponse {
  counterparties: CounterpartyRow[];
  /** Router / aggregator / flash-loan PDAs (legs of SWAP / FLASH_*) — same
   *  row shape, surfaced separately so they don't drown out the main list. */
  routers: CounterpartyRow[];
  /** Sum across the `counterparties` list only. */
  totals: { inflowUsd: number; outflowUsd: number };
}

// ─── DeFi positions (raw) ──────────────────────────────────────────────────

export interface KaminoLegAmount {
  mint: string;
  /** Native units (decimals already applied), as a JS string. */
  amount: string;
  usd: number;
  /** Annualised yield as a decimal ratio (0.07 = 7%). For klend deposits this
   *  is the reserve's supply APY (net of protocol take rate); for borrows
   *  it's the borrow APY (cost). Null when SDK couldn't compute. Kvault /
   *  CLMM legs leave this null — vault APY is on the position itself. */
  apy?: number | null;
}

interface KaminoPositionBase {
  positionId: string;
  ownerAddress: string;
  /** Net USD value of this position. For klend obligations (borrow / multiply
   *  / long / short) this is netAccountValue (deposits − borrows). */
  valueUsd: number;
  protocol: 'kamino';
  fetchedAt: string;
}

export interface KaminoLendPosition extends KaminoPositionBase {
  kind: KaminoLendKind;
  market: string;
  marketName: string | null;
  obligationAddress: string;
  tag: number;
  tagLabel: string;
  deposits: KaminoLegAmount[];
  borrows: KaminoLegAmount[];
  /** UI-suitable LTV ratio (0..1). Null when no borrows. */
  ltv: number | null;
  liquidationLtv: number | null;
  netAccountUsd: number;
}

export interface KaminoVaultPosition extends KaminoPositionBase {
  kind: 'kvault';
  vaultAddress: string;
  shareMint: string;
  shares: string;
  underlyingMint: string;
  underlyingAmount: string;
  apy: number | null;
}

export type KaminoClmmDex = 'ORCA' | 'RAYDIUM' | 'METEORA';

export interface KaminoClmmPosition extends KaminoPositionBase {
  kind: 'clmm';
  strategy: string;
  shareMint: string;
  shares: string;
  dex: KaminoClmmDex;
  tokenA: KaminoLegAmount;
  tokenB: KaminoLegAmount;
  range: {
    lower: number;
    upper: number;
    current: number;
    inRange: boolean;
  } | null;
}

export interface KaminoFarmStakePosition extends KaminoPositionBase {
  kind: 'farm_stake';
  farmAddress: string;
  userStateAddress: string;
  stakedMint: string;
  stakedDecimals: number;
  stakedAmount: string;
  selfRewards: string | null;
  rewards: Array<{ mint: string; amount: string }>;
  lockEndsAt: number | null;
  /** Currently always null — needs USD prices for staked + reward tokens
   *  which aren't available cheaply in the adapter. */
  apy: number | null;
}

export type KaminoPosition =
  | KaminoLendPosition
  | KaminoVaultPosition
  | KaminoClmmPosition
  | KaminoFarmStakePosition;

// ─── Meteora ───────────────────────────────────────────────────────────────

export interface MeteoraLegAmount {
  mint: string;
  /** Native units (decimals already applied), as a JS string. */
  amount: string;
  usd: number;
}

interface MeteoraPositionBase {
  /** Stable identifier — DLMM lbPair-keyed, DAMM v2 position address, or
   *  synthetic m3m3:vault:owner key. */
  positionId: string;
  ownerAddress: string;
  /** Net USD. May be 0 when underlyings are non-stable; in that case the
   *  dashboard tops up DefiLlama prices before folding into Holdings. */
  valueUsd: number;
  protocol: 'meteora';
  fetchedAt: string;
}

export interface MeteoraDlmmPosition extends MeteoraPositionBase {
  kind: 'dlmm';
  lbPair: string;
  /** All position PDAs aggregated into this row (typical: 1; users with
   *  multiple bin ranges in the same pool will have several). */
  positionAddresses: string[];
  tokenX: MeteoraLegAmount;
  tokenY: MeteoraLegAmount;
  /** Bin range. Aggregated across positions: lower=MIN, upper=MAX. */
  range: {
    lowerBinId: number;
    upperBinId: number;
    activeBinId: number;
    inRange: boolean;
  } | null;
  /** Unclaimed fees per side, native units. UI-only; not folded into
   *  amounts to avoid double-counting after the user later claims. */
  fees: { x: string; y: string };
}

export interface MeteoraDammV2Position extends MeteoraPositionBase {
  kind: 'damm_v2';
  pool: string;
  positionAddress: string;
  positionNftAccount: string;
  tokenA: MeteoraLegAmount;
  tokenB: MeteoraLegAmount;
}

export interface MeteoraM3m3Position extends MeteoraPositionBase {
  kind: 'm3m3_stake';
  vaultAddress: string;
  /** Synthetic stable key (vault:owner) — see backend adapter. */
  stakeEscrowAddress: string;
  stakedMint: string;
  stakedDecimals: number;
  /** Native units (decimals applied) as a JS string. */
  stakedAmount: string;
  /** Unclaimed fee balances keyed by reward mint, native units. */
  rewards: Array<{ mint: string; amount: string }>;
}

export type MeteoraPosition =
  | MeteoraDlmmPosition
  | MeteoraDammV2Position
  | MeteoraM3m3Position;

// ─── Jupiter ───────────────────────────────────────────────────────────────

interface JupiterPositionBase {
  positionId: string;
  ownerAddress: string;
  /** Net USD. Perp longs are positive, shorts are negative — `getNetUsd`
   *  cleanly nets a delta-hedged account. Limit orders / DCA are always
   *  positive (locked input). */
  valueUsd: number;
  protocol: 'jupiter';
  fetchedAt: string;
}

export interface JupiterPerpPosition extends JupiterPositionBase {
  kind: 'perp_long' | 'perp_short';
  positionAddress: string;
  /** Side mint (SOL/BTC/ETH on mainnet). */
  sideMint: string;
  side: 'long' | 'short';
  /** Notional position size in USD (always positive — sign on `kind`). */
  sizeUsd: number;
  /** Collateral USD backing the position (JLP basis). */
  collateralUsd: number;
  /** Unrealised PnL in USD. */
  pnlUsd: number;
  /** sizeUsd / collateralUsd. Null when collateral is 0. */
  leverage: number | null;
  /** Liquidation price (USD per side-token). Null when unavailable. */
  liquidationPrice: number | null;
  /** Open price snapshot (USD per side-token). Null when missing. */
  openPrice: number | null;
}

export interface JupiterLimitOrderPosition extends JupiterPositionBase {
  kind: 'limit_order';
  orderAddress: string;
  inputMint: string;
  inputDecimals: number;
  outputMint: string;
  outputDecimals: number;
  /** Remaining input native-units (decimals applied), as a JS string. */
  inputAmount: string;
  /** Remaining target output native-units (decimals applied). */
  outputAmount: string;
  /** outputAmount / inputAmount. Display-only. */
  limitPrice: number | null;
  /** Order expiry unix-seconds. Null when none. */
  expiredAt: number | null;
}

export interface JupiterDcaPosition extends JupiterPositionBase {
  kind: 'dca';
  dcaAddress: string;
  inputMint: string;
  inputDecimals: number;
  outputMint: string;
  outputDecimals: number;
  /** Remaining input native-units (decimals applied). */
  inputAmount: string;
  /** Cumulative output already received, native-units. Display-only. */
  outputReceived: string;
  /** Per-cycle input native amount. Display-only. */
  inAmountPerCycle: string;
  cycleFrequencySeconds: number;
  /** Unix-seconds of next scheduled fill. Null when paused. */
  nextCycleAt: number | null;
  /** Created-at unix-seconds. */
  createdAt: number | null;
}

export type JupiterPosition =
  | JupiterPerpPosition
  | JupiterLimitOrderPosition
  | JupiterDcaPosition;

// ─── DeFi positions union (raw) ────────────────────────────────────────────

export type DefiPosition = KaminoPosition | MeteoraPosition | JupiterPosition;

export interface DefiPositionRow {
  walletId: string;
  position: DefiPosition;
}

export interface DefiResponse {
  positions: DefiPositionRow[];
  totals: { totalUsd: number; positionsCount: number };
  fetchedAt: string;
}
