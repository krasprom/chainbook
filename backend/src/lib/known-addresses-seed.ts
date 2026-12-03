/**
 * System-curated counterparty labels.
 *
 * Address sources are official program IDs / canonical authority addresses
 * cross-checked against documented references. The map is appended over time
 * (re-seeding is idempotent via ON CONFLICT DO NOTHING).
 *
 * Categories:
 *   dex      — automated market makers, aggregators, order-book DEXes
 *   staking  — liquid staking pools, native stake-pool programs
 *   lending  — money-market protocols
 *   perps    — perpetuals / leveraged derivatives
 *   bridge   — cross-chain bridges
 *   nft      — NFT marketplaces
 *   system   — Solana core programs (System, Token, ATA, etc.)
 */
export interface KnownAddressSeed {
  address: string;
  name: string;
  category: 'dex' | 'staking' | 'lending' | 'perps' | 'bridge' | 'nft' | 'system' | 'wallet';
}

export const KNOWN_ADDRESSES_SEED: ReadonlyArray<KnownAddressSeed> = [
  // ── DEX / aggregators ──────────────────────────────────────────────────
  { address: 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4', name: 'Jupiter Aggregator v6', category: 'dex' },
  { address: 'JUP4Fb2cqiRUcaTHdrPC8h2gNsA2ETXiPDD33WcGuJB', name: 'Jupiter Aggregator v4', category: 'dex' },
  { address: '675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8', name: 'Raydium AMM', category: 'dex' },
  { address: 'CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK', name: 'Raydium CLMM', category: 'dex' },
  { address: 'CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C', name: 'Raydium CPMM', category: 'dex' },
  { address: 'whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc', name: 'Orca Whirlpool', category: 'dex' },
  { address: 'LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo', name: 'Meteora DLMM', category: 'dex' },
  { address: 'Eo7WjKq67rjJQSZxS6z3YkapzY3eMj6Xy8X5EQVn5UaB', name: 'Meteora dynamic AMM', category: 'dex' },
  { address: 'PhoeNiXZ8ByJGLkxNfZRnkUfjvmuYqLR89jjFHGqdXY', name: 'Phoenix DEX', category: 'dex' },
  { address: '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P', name: 'pump.fun bonding curve', category: 'dex' },
  { address: 'pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA', name: 'pump.fun AMM', category: 'dex' },
  { address: 'EewxydAPCCVuNEyrVN68PuSYdQ7wKn27V9Gjeoi8dy3S', name: 'Lifinity', category: 'dex' },
  { address: 'SSwpkEEcbUqx4vtoEByFjSkhKdCT862DNVb52nZg1UZ', name: 'Saber stable swap', category: 'dex' },

  // ── Staking ────────────────────────────────────────────────────────────
  { address: 'MarBmsSgKXdrN1egZf5sqe1TMThczhMLJedb2BHcgB7', name: 'Marinade Liquid Staking', category: 'staking' },
  { address: 'BondQ7KqZreTcW2UbeTNDcLCJQ3aXAtLn2Fm6ftaJDU', name: 'Validator Bond Program', category: 'staking' },
  { address: 'SPoo1Ku8WFXoNDMHPsrGSTSG1Y47rzgn41SLUNakuHy', name: 'SPL Stake Pool program', category: 'staking' },
  { address: 'Stake11111111111111111111111111111111111111', name: 'Stake Program', category: 'staking' },

  // ── Lending / borrowing ────────────────────────────────────────────────
  { address: 'So1endDq2YkqhipRh3WViPa8hdiSpxWy6z3Z6tMCpAo', name: 'Solend', category: 'lending' },
  { address: 'KLend2g3cP87fffoy8q1mQqGKjrxjC8boSyAYavgmjD', name: 'Kamino Lend', category: 'lending' },
  { address: 'MFv2hWf31Z9kbCa1snEPYctwafyhdvnV7FZnsebVacA', name: 'MarginFi v2', category: 'lending' },

  // ── Perps / derivatives ────────────────────────────────────────────────
  { address: 'dRiftyHA39MWEi3m9aunc5MzRF1JYuBsbn6VPcn33UH', name: 'Drift', category: 'perps' },
  { address: '4MangoMjqJ2firMokCjjGgoK8d4MXcrgL7XJaL3w6fVg', name: 'Mango v4', category: 'perps' },
  { address: 'ZETAxsqBRek56DhiGXrn75yj2NHU3aYUnxvHXpkf3aD', name: 'Zeta Markets', category: 'perps' },

  // ── Bridges ────────────────────────────────────────────────────────────
  { address: 'wormDTUJ6AWPNvk59vGQbDvGJmqbDTdgWgAqcLBCgUb', name: 'Wormhole Token Bridge', category: 'bridge' },
  { address: 'worm2ZoG2kUd4vFXhvjh93UUH596ayRfgQ2MgjNMTth', name: 'Wormhole Core Bridge', category: 'bridge' },

  // ── NFT marketplaces ───────────────────────────────────────────────────
  { address: 'M2mx93ekt1fmXSVkTrUL9xVFHkmME8HTUi5Cyc5aF7K', name: 'Magic Eden v2', category: 'nft' },
  { address: 'TSWAPaqyCSx2KABk68Shruf4rp7CxcNi8hAsbdwmHbN', name: 'Tensor', category: 'nft' },

  // ── Solana system programs ─────────────────────────────────────────────
  { address: '11111111111111111111111111111111', name: 'System Program', category: 'system' },
  { address: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', name: 'SPL Token', category: 'system' },
  { address: 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb', name: 'SPL Token-2022', category: 'system' },
  { address: 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL', name: 'Associated Token Account', category: 'system' },
  { address: 'ComputeBudget111111111111111111111111111111', name: 'Compute Budget', category: 'system' },
  { address: 'Vote111111111111111111111111111111111111111', name: 'Vote Program', category: 'system' },
  { address: 'BPFLoaderUpgradeab1e11111111111111111111111', name: 'BPF Loader (upgradeable)', category: 'system' },
];
