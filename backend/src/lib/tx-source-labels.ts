/**
 * Map Helius Enhanced API `transaction.source` enum values to friendly
 * counterparty labels. Used as the last-resort label when neither the user's
 * Address Book nor the curated `known_addresses` table covers the raw PDA
 * involved in the leg.
 *
 * Returning `null` means "do not relabel" — keep the raw counterparty
 * address. Generic system sources (SYSTEM_PROGRAM, SOLANA_PROGRAM_LIBRARY)
 * fall in this bucket: they describe vanilla SOL/SPL transfers where the
 * counterparty is a real wallet, not a protocol.
 */
const TX_SOURCE_LABELS: Record<string, string | null> = {
  // DEX / aggregators
  JUPITER: 'Jupiter',
  RAYDIUM: 'Raydium',
  ORCA: 'Orca',
  METEORA: 'Meteora',
  PHOENIX: 'Phoenix',
  PUMP_FUN: 'pump.fun',
  PUMPFUN: 'pump.fun',
  ALDRIN: 'Aldrin',
  CROPPER: 'Cropper',
  CYKURA: 'Cykura',
  GOOSEFX: 'GooseFX',
  INVARIANT: 'Invariant',
  LIFINITY: 'Lifinity',
  MERCURIAL: 'Mercurial',
  SABER: 'Saber',
  SAROS: 'Saros',
  SERUM: 'Serum',
  STEPN: 'STEPN',
  STEP_FINANCE: 'Step Finance',
  SYMMETRY: 'Symmetry',
  UNKNOWN: null,

  // Staking
  MARINADE: 'Marinade',
  STAKE_PROGRAM: 'Stake Program',
  SOLBLAZE: 'SolBlaze',

  // NFT marketplaces
  MAGIC_EDEN: 'Magic Eden',
  TENSOR: 'Tensor',
  HYPERSPACE: 'Hyperspace',
  HADESWAP: 'HadeSwap',
  SOLANART: 'Solanart',
  CARDINAL: 'Cardinal',
  METAPLEX: 'Metaplex',
  CANDY_MACHINE_V2: 'Candy Machine v2',
  CANDY_MACHINE_V3: 'Candy Machine v3',

  // Lending / perps
  SOLEND: 'Solend',
  KAMINO: 'Kamino',
  MARGINFI: 'MarginFi',
  DRIFT: 'Drift',
  MANGO: 'Mango',
  ZETA: 'Zeta',

  // Bridges
  WORMHOLE: 'Wormhole',
  ALLBRIDGE: 'Allbridge',
  PORTAL: 'Portal Bridge',

  // System (don't relabel — counterparty is a real wallet)
  SYSTEM_PROGRAM: null,
  SOLANA_PROGRAM_LIBRARY: null,
  ASSOCIATED_TOKEN_PROGRAM: null,
  COMPUTE_BUDGET: null,
  ADDRESS_LOOKUP_TABLE: null,

  // Wallet clients — Helius surfaces these in `tx.source` to indicate the
  // *user's* wallet app that signed the tx (Phantom / Solflare / etc.).
  // This is metadata about the SENDER's tooling, NOT a description of the
  // counterparty on the other side of the transfer. Mapping them to null
  // keeps the heuristic fallback (which would otherwise turn PHANTOM into
  // a polite "Phantom") from mislabelling an ordinary receiver address.
  PHANTOM: null,
  SOLFLARE: null,
  BACKPACK: null,
  GLOW: null,
  SLOPE: null,
  TRUST_WALLET: null,
  COINBASE_WALLET: null,
  MATH_WALLET: null,
  TIPLINK: null,
};

export function labelForTxSource(source: string | null | undefined): string | null {
  if (!source) return null;
  if (source in TX_SOURCE_LABELS) return TX_SOURCE_LABELS[source] ?? null;
  // Heuristic for unknown: convert SCREAMING_SNAKE_CASE → "Title Case"
  return source
    .split('_')
    .map((w) => (w.length > 0 ? w[0]!.toUpperCase() + w.slice(1).toLowerCase() : ''))
    .join(' ');
}
