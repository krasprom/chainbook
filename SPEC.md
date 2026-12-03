# SPEC.md — Chainbook

> Single source of truth for the Chainbook project. Updated as requirements evolve.

## 1. Project Overview

**Chainbook** is a blockchain accounting & reporting web application. Users track, organize, and visualize transfers between wallets and counterparties on blockchain networks (Solana first, architecture supports adding others).

### 1.1. Glossary

| Term | Definition |
|------|-----------|
| **User** | The currently authenticated person using the system |
| **Counterparty** | Any other wallet address involved in transfers. May include user's own secondary wallets (marked with `me` flag) |
| **Transfer** | A single directed movement of a token between two wallets, extracted and normalized from a blockchain transaction. NOT a raw transaction — one transaction may produce 0..N transfers |
| **Transaction** | A raw blockchain transaction (has signature, fee, instructions). Internal concept, not directly exposed to users |
| **Wallet (user's)** | A blockchain address registered in Configuration → Wallets. System syncs transfers for these wallets |
| **Contact** | An entry in Address Book: a wallet address + label + notes. Used to display human-readable names instead of raw addresses |
| **Wallet Label** | Human-readable name for a wallet address. Comes from either Wallets config (user's wallets) or Address Book (contacts) |
| **Category** | User-defined label for classifying transfers (e.g., "Salary", "Infrastructure") organized in tree hierarchies |
| **Rule** | System or user-defined filter that controls which transfers are shown/hidden and how they are grouped |
| **Connector/Adapter** | Module that fetches raw data from an external blockchain data provider (e.g., Helius for Solana) and normalizes it to the internal `Transfer` model |

### 1.2. Tech Stack

```
Frontend:  Vue 3 + Vite + TypeScript + Pinia
Backend:   Node.js + Express + TypeScript
Database:  PostgreSQL (primary persistent storage)
Cache:     Redis (optional — for sync job queues, rate limiting)
Auth:      JWT (email/password for v1; OAuth + wallet connect for v2)
Monorepo:  Single repo, shared types between frontend & backend
```

### 1.3. Architecture Principles

1. **Adapter Pattern** — External data providers (Helius, future providers) are implemented as adapters behind a common interface. Adding a new blockchain = writing a new adapter. Output is always the same `Transfer` model.
2. **Minimize External API Calls** — Cache aggressively. Token symbols, decimals, fetched transfers — all stored in DB. Never re-fetch data that's already persisted. This applies to: transfers, token metadata (symbol, decimals), and historical prices.
3. **Separation of Concerns** — Backend handles data sync, storage, business logic. Frontend is a pure consumer of the REST API.
4. **Multi-chain Ready** — Every entity has a `blockchain` field (enum: `solana`, ...). Queries always filter by blockchain. DB schema supports adding chains without migration.

---

## 2. Data Model

### 2.1. Core Entities

```
USER
  id              uuid PK
  email           string unique
  password_hash   string
  name            string
  language        string default 'en'
  country         string nullable
  timezone        string nullable
  time_format     string nullable
  avatar_url      string nullable
  created_at      timestamp
  updated_at      timestamp

WALLET
  id              uuid PK
  user_id         uuid FK → USER
  address         string
  label           string nullable
  blockchain      enum('solana') default 'solana'
  last_synced_at  timestamp nullable
  created_at      timestamp

TRANSFER
  id              uuid PK
  user_id         uuid FK → USER
  wallet_id       uuid FK → WALLET
  signature       string (blockchain tx hash)
  block_time      timestamp
  direction       enum('in', 'out')
  from_address    string
  to_address      string
  mint            string (token mint address)
  symbol          string nullable (cached from TOKEN_METADATA)
  amount          numeric (human-readable)
  amount_raw      string (raw smallest units)
  decimals        int
  type            string (transfer, fee, swap, stake, etc.)
  price_usd       numeric nullable (historical)
  visible         boolean default true
  is_manual       boolean default false
  blockchain      enum('solana') default 'solana'
  source          string ('helius', 'manual', etc.)
  raw_data        jsonb nullable (original API response)
  synced_at       timestamp nullable
  created_at      timestamp

  UNIQUE(signature, wallet_id, mint, direction, from_address, to_address)

CONTACT
  id              uuid PK
  user_id         uuid FK → USER
  address         string
  label           string
  note            string nullable
  is_me           boolean default false
  is_suspicious   boolean default false
  created_at      timestamp
  updated_at      timestamp

TOKEN_METADATA
  mint            string PK
  blockchain      enum('solana')
  symbol          string nullable
  decimals        int nullable
  fetched_at      timestamp

CATEGORY_TREE
  id              uuid PK
  user_id         uuid FK → USER
  name            string ('Balance Sheet', 'Custom 1', 'Custom 2')
  tree_type       enum('balance_sheet', 'custom')
  created_at      timestamp

CATEGORY
  id              uuid PK
  tree_id         uuid FK → CATEGORY_TREE
  parent_id       uuid FK → CATEGORY nullable (for hierarchy)
  name            string
  sort_order      int default 0
  created_at      timestamp

CATEGORY_ASSIGNMENT
  id              uuid PK
  transfer_id     uuid FK → TRANSFER
  category_id     uuid FK → CATEGORY
  UNIQUE(transfer_id, category_id)

RULE
  id              uuid PK
  user_id         uuid FK → USER
  rule_type       string (see §2.3)
  config          jsonb
  enabled         boolean default false
  created_at      timestamp
```

### 2.2. Transfer Types (enum)

**Transfers:** `TRANSFER`, `SOL_TRANSFER`, `SPL_TRANSFER`, `TRANSFER_CHECKED`

**DeFi/Staking:** `STAKE`, `DEACTIVATE_STAKE`, `DEACTIVATE_LIQUID_STAKE`, `WITHDRAW_STAKE`, `INSTANT_UNSTAKE`, `ADD_POOL_LIQUIDITY`, `WITHDRAW_POOL_LIQUIDITY`, `GET_LIQUID_TOKENS`, `BORROW`, `REPAY`

**Token ops:** `MINT`, `MINT_TO`, `BURN`, `SWAP`, `CREATE_ACCOUNT`, `CLOSE_ACCOUNT`, `SYNC_NATIVE`, `UNWRAP`, `MERGE_STAKE_ACCOUNTS`

**NFT:** `BUY_NFT`, `SELL_NFT`, `BUY_BID_NFT`, `SELL_BID_NFT`, `NFT_TRANSFER`

**System:** `FEE`

### 2.3. Rule Types

| Rule Type | Config | Effect |
|-----------|--------|--------|
| `hide_fee` | — | Hide all transfers with type=FEE |
| `hide_below_amount` | `{ threshold_usd: number }` | Hide transfers where `amount × price_usd < threshold` |
| `hide_nft` | — | Hide all NFT-related transfer types |
| `hide_type` | `{ type: string }` | Hide transfers of a specific type |
| `group_transfers` | `{ types: string[] }` | Group TRANSFER + SOL_TRANSFER + SPL_TRANSFER + TRANSFER_CHECKED under one label |
| `group_nft` | `{ types: string[] }` | Group all NFT types under one label |

---

## 3. Scope: Version 1 (MVP)

### IN v1:
- **Auth**: Email/password registration + login (JWT)
- **Transfers page**: Full table with filters, search, pagination, visibility toggle
- **Manual transfer entry**: Create transfers manually
- **Sync engine**: Background sync of transfers from Helius for configured wallets
- **Configuration → Wallets**: CRUD for user's tracked wallets
- **Configuration → Address Book**: CRUD for contacts/counterparties
- **Configuration → Rules**: Toggle-based rules for hiding/grouping transfers
- **Configuration → Categories**: Tree-based category management + assignment to transfers
- **Dark mode** (frontend toggle)
- **Sync status indicator** in header (SYNCED / LOADING)

### OUT of v1 (deferred):
- OAuth (Google, Apple, GitHub)
- Wallet Connect authentication
- Portfolio page
- Report generation (PDF/CSV)
- Full Profile page (subscription plan, photo upload)
- Historical price column (code exists but not wired to UI)
- Bulk actions (select all, mass visibility change)
- Client-side encryption with asymmetric keys
- Multi-blockchain support (only Solana in v1, but schema is ready)

---

## 4. Backend API Design

### 4.1. Auth

```
POST   /api/auth/register     { email, password, name }         → { token, user }
POST   /api/auth/login        { email, password }               → { token, user }
GET    /api/auth/me                                              → { user }
```

### 4.2. Wallets

```
GET    /api/wallets                                              → Wallet[]
POST   /api/wallets           { address, label, blockchain }    → Wallet
PUT    /api/wallets/:id       { label }                         → Wallet
DELETE /api/wallets/:id                                          → 204
POST   /api/wallets/:id/sync                                     → { status: "queued" }
```

### 4.3. Transfers

```
GET    /api/transfers         ?page&limit&blockchain&dateFrom&dateTo&direction&mint&walletId&visible&type&contactAddress&amountFrom&amountTo&search
                                                                 → { data: Transfer[], total, page, limit }
POST   /api/transfers         { manual transfer fields }        → Transfer
PUT    /api/transfers/:id     { visible, category_ids }         → Transfer
GET    /api/transfers/stats                                      → { total, filtered }
```

### 4.4. Contacts (Address Book)

```
GET    /api/contacts          ?search&is_me&is_suspicious&page&limit
                                                                 → { data: Contact[], total }
POST   /api/contacts          { address, label, note, is_me }  → Contact
PUT    /api/contacts/:id      { label, note, is_me, is_suspicious }  → Contact
DELETE /api/contacts/:id                                          → 204
```

### 4.5. Categories

```
GET    /api/category-trees                                        → CategoryTree[] (with nested categories)
POST   /api/category-trees    { name, tree_type }               → CategoryTree
PUT    /api/category-trees/:id { name }                          → CategoryTree
DELETE /api/category-trees/:id                                    → 204

POST   /api/categories        { tree_id, parent_id?, name }     → Category
PUT    /api/categories/:id    { name, parent_id, sort_order }   → Category
DELETE /api/categories/:id                                        → 204

POST   /api/transfers/:id/categories   { category_ids: uuid[] } → CategoryAssignment[]
```

### 4.6. Rules

```
GET    /api/rules                                                 → Rule[]
PUT    /api/rules/:id         { enabled, config }               → Rule
```

Rules are seeded per user on registration with sensible defaults (all disabled). No CREATE/DELETE — fixed set of rule types.

### 4.7. Sync

```
POST   /api/sync              { wallet_id? }                    → { job_id }
GET    /api/sync/status                                          → { status: "synced" | "syncing", last_synced_at }
```

---

## 5. Frontend Structure (Vue 3)

```
frontend/src/
├── views/
│   ├── LoginView.vue
│   ├── RegisterView.vue
│   ├── TransfersView.vue          ← main page
│   └── ConfigurationView.vue      ← tabs: Wallets, AddressBook, Rules, Categories
├── components/
│   ├── layout/
│   │   ├── AppHeader.vue          ← logo, sync status, user menu
│   │   ├── AppSidebar.vue         ← navigation menu
│   │   └── AppLayout.vue
│   ├── transfers/
│   │   ├── TransferTable.vue
│   │   ├── TransferFilters.vue
│   │   ├── TransferSearch.vue
│   │   ├── TransferPagination.vue
│   │   ├── TransferAddModal.vue   ← manual entry form
│   │   ├── TransferRow.vue
│   │   └── TransferStats.vue      ← "Showing X of Y"
│   ├── config/
│   │   ├── WalletsTab.vue
│   │   ├── AddressBookTab.vue
│   │   ├── RulesTab.vue
│   │   └── CategoriesTab.vue
│   └── common/
│       ├── WalletAddress.vue      ← truncated address + copy + label
│       ├── TokenAmount.vue        ← colored amount with symbol
│       ├── FilterTag.vue
│       └── ConfirmDialog.vue
├── composables/
│   ├── useAuth.ts
│   ├── useTransfers.ts
│   ├── useWallets.ts
│   ├── useContacts.ts
│   └── useSync.ts
├── stores/                        ← Pinia
│   ├── auth.ts
│   ├── transfers.ts
│   └── config.ts
├── api/
│   └── client.ts                  ← Axios/fetch wrappers
├── router/
│   └── index.ts
└── types/
    └── index.ts                   ← shared types
```

---

## 6. Sync Engine Design

### 6.1. Flow

```
User adds wallet → POST /api/wallets
  → Backend triggers initial sync
  → Sync worker: HeliusAdapter.fetchAllTransfers(address)
    → For each page: normalize → check DB for existing signatures → insert new only
    → Resolve unknown mints via getAssetBatch → cache in TOKEN_METADATA
    → (Optional v2) Fetch prices via DefiLlama → update price_usd
  → Update sync status → push to frontend via polling
```

### 6.2. Incremental Sync

- On subsequent syncs, query only transactions **after** the latest `block_time` in DB for that wallet
- Use `after-signature` parameter in Helius Enhanced API
- Dedup by composite unique constraint on TRANSFER table

### 6.3. API Call Optimization

| Data | Cache Strategy |
|------|---------------|
| Transfers (from Helius) | Persist in `transfers` table. Never re-fetch existing signatures |
| Token symbol/decimals | Persist in `token_metadata` table. Only fetch for unknown mints |
| Historical prices | Persist in `transfer.price_usd`. Only fetch once per transfer |
| Contact labels | Serve from `contacts` table. No external calls |

---

## 7. Existing Code Assets

The following modules are already implemented and tested. They should be moved into the backend's service layer without rewriting.

| File | Purpose | Tests |
|------|---------|-------|
| `src/helius.ts` | Helius API client (Wallet API, Enhanced API, DAS RPC) | `live.test.ts` |
| `src/normalize.ts` | EnhancedTransaction → WalletTransfer normalizer (leg/netted modes) | `normalize.test.ts` |
| `src/types.ts` | Helius API TypeScript types + SOL constants | `schema.test.ts` |
| `src/symbols.ts` | Token symbol resolver via Helius DAS | `symbols.test.ts` |
| `src/prices.ts` | Historical price lookup via DefiLlama | — |

---

## 8. Implementation Phases

### Phase 1: Backend Core
1. Project setup: Express + TypeScript + PostgreSQL + migrations
2. Auth: register, login, JWT middleware
3. DB schema: all tables from §2.1
4. REST API: Wallets CRUD, Contacts CRUD
5. Integrate existing Helius adapter into backend service layer
6. Sync engine: initial + incremental sync for a wallet
7. Transfers API with filters and pagination

### Phase 2: Backend Configuration
1. Categories CRUD + tree structure
2. Category assignment to transfers
3. Rules engine (apply rules as query filters)
4. Transfer stats endpoint

### Phase 3: Frontend Shell
1. Vue 3 + Vite project setup
2. Auth pages (login, register)
3. Layout: sidebar, header with sync status
4. Router: Transfers, Configuration
5. API client setup with JWT interceptor

### Phase 4: Frontend Transfers
1. Transfer table with all columns
2. Filter panel (visible + hidden filters)
3. Active filter tags + reset
4. Search by signature/address
5. Pagination
6. Visibility toggle per row
7. Manual transfer add modal
8. Sync button

### Phase 5: Frontend Configuration
1. Wallets tab: table + add/edit/delete
2. Address Book tab: table + search + filters + CRUD
3. Rules tab: toggles + config inputs
4. Categories tab: 3-column tree view + CRUD

### Phase 6: Polish
1. Dark mode
2. Responsive design
3. Error handling & loading states
4. Wallet address component (truncate + copy + label resolution)
5. Color-coded amounts (green=in, red=out)
