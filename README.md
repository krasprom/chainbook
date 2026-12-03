# Chainbook

**Personal accounting for Solana wallets.**
Chainbook turns raw on-chain history into a single readable ledger across many wallets: every transfer classified, multi-leg swaps collapsed into one net row, counterparties named, everything priced in USD at block time — with dashboards, point-in-time snapshots and tax exports on top.

Live: **https://chainbook.me**

Chainbook is read-only against Solana. It never touches private keys and never signs transactions.

---

## Why

Reading a block explorer is painful once more than a few things happen in one transaction, and no explorer knows that *you* know who Bob is, or that the wallet you stake from is your own cold storage. Chainbook keeps the ledger you would have kept yourself if you had infinite patience.

## Features

### Ledger

- **Many wallets, one feed.** Track any number of Solana addresses under one account and see them merged chronologically. Each wallet has a label and a colour that follow it through the table, filters and charts.
- **Typed transfers.** History is synced through the Helius Enhanced API and normalised into types such as `TRANSFER`, `SWAP`, `STAKE`, `UNSTAKE`, `BRIDGE`, `BURN` and fees, with direction inferred from your wallets' point of view. Transactions Helius reports as `UNKNOWN` are reclassified from the program ids involved where possible.
- **Net-collapse of multi-leg transactions.** A swap or flash loan that arrives as three to six legs renders as one net row (SOL and wSOL are treated as one asset). One click expands the original legs.
- **Named counterparties.** Addresses resolve through your own contacts, a curated list of known Solana protocols, and the source reported by the transaction itself.
- **USD at block time.** Amounts are priced with DefiLlama historical prices, with a CoinGecko fallback, an implied price derived from swap ratios, and USD stablecoins pinned to $1.00.
- **Categories, notes and manual entries.** Assign rows to your own category trees (auto-assigned for counterparties you categorised before), pin free-form notes, and record off-chain movements by hand.
- **Filters.** Slice by wallet, direction, type, category, date range, amount, and full-text search over signatures, addresses and notes. Filter state survives reloads.

### Spam and address-poisoning protection

- **Anti-spoofing.** Detects lookalike addresses built to make you copy the wrong recipient (prefix/suffix and fuzzy matches against your trusted set) and dust-spray transfers.
- **Block-list.** Block a counterparty or a spam mint in one click; blocked rows are hidden by default.
- **System rent hidden.** Stake-account and token-account rent movements are tagged and kept out of the way.

### Dashboard

- KPI strip, holdings and net-flow charts, asset concentration, top counterparties and recent activity, filterable by wallet, asset and period.
- Holdings are anchored to the true on-chain balance rather than integrated from history alone.
- **Live DeFi positions:** Kamino (lending, vaults, liquidity, farms), Meteora (DLMM, DAMM v2, stake-for-fee) and Jupiter (perpetuals, limit orders, DCA).
- **Stake accounts** with their current state.

### Snapshots

Reconstruct per-token holdings and their USD value for any past date, and export the result.

### Reports and tax exports

- **Transaction export** as a Koinly Universal CSV, with a caveats table for unpriced or ambiguous rows and a per-row "pull price" action.
- **Capital gains** computed from the ledger with jurisdiction-specific cost-basis rules:
  - United States — FIFO, Form 8949 columns, short/long term;
  - Germany — FIFO with the one-year exemption (§23 EStG, Anlage SO);
  - United Kingdom — HMRC Section 104 pooling (SA108).

  Amounts are reported in USD. Switzerland (year-end wealth valuation) is registered but not yet enabled. These exports are a bookkeeping aid, not tax advice.

### Validator accounts (optional module)

Operators can add a vote + identity pair as one object and get an epoch-level ledger — inflation commission, block rewards, vote fees, Jito MEV claims and the admission ticket — without collecting vote transactions, plus a reconciliation of anything the epoch rows do not explain. The module is switched on per account and globally with `VALIDATORS_ENABLED`.

### Explain a transaction (optional)

For complex transactions, an "Explain" action produces a plain-English description using the Anthropic API. It is available only when `ANTHROPIC_API_KEY` is configured, is rate-limited per user and capped by a daily budget.

### Account, privacy and data ownership

- **Sign-in** with email and password, Google, GitHub, or a Solana wallet (signed challenge). One account can hold several identities.
- **Optional end-to-end label encryption.** Wallet and contact labels are encrypted in the browser; the server never holds the key.
- **Backup and restore.** Download the full state of an account as one file and restore it later.
- **Activity log** of account actions in Settings.

## Stack

| Layer | Stack |
|---|---|
| Frontend | Vue 3 + Vite, Pinia, Vue Router |
| Backend | Express + TypeScript, zod |
| Database | PostgreSQL 16 via Drizzle ORM |
| On-chain data | Helius Enhanced API + RPC |
| Prices | DefiLlama, CoinGecko fallback |
| Tests | Vitest (PGlite for backend integration tests) |

## Getting started

Requirements: Node.js 20.10+, PostgreSQL 16 (a `docker-compose.yml` with a matching database is included) and a [Helius](https://www.helius.dev) API key.

```bash
docker compose up -d                       # local Postgres on :5432
cp backend/.env.example backend/.env       # then set HELIUS_API_KEY
npm install
npm run migrate                            # apply database migrations
npm run dev                                # backend :3000, frontend :5173
```

Open http://localhost:5173, register an account and add a wallet.

Other commands:

```bash
npm run typecheck      # all workspaces
npm test               # backend and frontend test suites
npm run build
```

Optional features (Google/GitHub sign-in, DeFi adapters, validator module, Explain) are controlled by the variables documented in `backend/.env.example`.

## Repository layout

```
backend/    Express API, sync pipeline, adapters, tax-export engine, migrations
frontend/   Vue 3 single-page app
docs/       architecture, business rules, cost basis, auth, testing, design specs
examples/   sample API payloads used as test fixtures
```

Start with [`docs/architecture.md`](docs/architecture.md) and [`docs/business-logic.md`](docs/business-logic.md); the long-term plan is in [`SPEC.md`](SPEC.md).

## License

[MIT](LICENSE)
