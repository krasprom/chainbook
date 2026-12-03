/**
 * AI-generated tx explanations via Anthropic Claude.
 *
 * The "Explain transaction" affordance in the UI hits this service. We assemble
 * a self-contained context — every leg this user has for the signature, the
 * raw Helius EnhancedTransaction (re-fetched on demand), plus labelled
 * counterparties from known-addresses / contacts / identity — and ask the
 * model to summarise what actually happened in plain English.
 *
 * Caching: results are persisted per (user_id, signature). The signature
 * itself is immutable on-chain; the per-user dimension lets the explanation
 * fold in user-private labels (wallet names, address-book labels, notes).
 *
 * Cost shape: Sonnet 4.6 input is ~$3 / 1M tokens, output ~$15 / 1M. A
 * typical tx context fits in ~3-5k input tokens; we cap output at 800. With
 * cache hits it's effectively free after the first click.
 */
import Anthropic from '@anthropic-ai/sdk';
import { eq, and, inArray, gte, sql } from 'drizzle-orm';
import { getDb } from '../db/db.js';
import {
  transfers,
  wallets,
  contacts,
  contactAddresses,
  txExplanations,
  type Transfer,
} from '../db/schema.js';
import { createHeliusClient } from '../adapters/helius.js';
import type { EnhancedTransaction } from '../adapters/helius-types.js';
import { lookupKnownAddresses } from './known-addresses.js';
import { resolveIdentities } from './identity.js';
import { labelForTxSource } from '../lib/tx-source-labels.js';
import { withUserLock } from '../lib/user-lock.js';

const DEFAULT_MODEL = 'claude-sonnet-4-6';
const MAX_OUTPUT_TOKENS = 800;
const MAX_INSTRUCTIONS_IN_CONTEXT = 40; // top-level only; inner already explode the count

// Anthropic pricing for the default model — used by the global daily budget
// gate. Hardcoded because the budget cap is intentionally conservative; if
// someone swaps in Opus or Haiku via ANTHROPIC_MODEL, the rough rate stays
// close enough to keep us from blowing the cap by orders of magnitude.
const COST_INPUT_PER_TOKEN_USD = 3 / 1_000_000;   // Sonnet 4.6 input: $3 / 1M
const COST_OUTPUT_PER_TOKEN_USD = 15 / 1_000_000; // Sonnet 4.6 output: $15 / 1M

function startOfUtcToday(): Date {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

function nextUtcMidnight(): Date {
  const t = startOfUtcToday();
  t.setUTCDate(t.getUTCDate() + 1);
  return t;
}

// Per-user mutex (shared helper). Without it, N concurrent uncached requests
// from the same user all pass the rate-limit gate (which only sees the
// committed row count, and our row is inserted AFTER the paid Anthropic call).
// Serialising per user makes the count read consistent with the write — and a
// user clicking "Explain" twice for the same sig sees the second hit the cache.
export class NarratorDisabledError extends Error {
  constructor() {
    super('Anthropic API key not configured');
    this.name = 'NarratorDisabledError';
  }
}

export class NarratorRateLimitError extends Error {
  constructor(
    public readonly retryAfterSec: number,
    public readonly scope: 'hour' | 'day' = 'hour',
  ) {
    super(`Rate limit exceeded (${scope})`);
    this.name = 'NarratorRateLimitError';
  }
}

/**
 * Hard ceiling: the day's collective Anthropic spend across all users has
 * exceeded EXPLAIN_GLOBAL_BUDGET_USD_PER_DAY. Resets at next UTC midnight.
 * Different from a per-user rate limit because it protects us, not the
 * user — single rogue user can't drain the wallet, and a botswarm can't
 * either, regardless of how many accounts they spin up.
 */
export class NarratorBudgetExhaustedError extends Error {
  constructor(public readonly retryAfterSec: number) {
    super('Daily AI budget exhausted');
    this.name = 'NarratorBudgetExhaustedError';
  }
}

export class TransferNotFoundError extends Error {
  constructor(public readonly signature: string) {
    super(`No transfers stored for signature ${signature}`);
    this.name = 'TransferNotFoundError';
  }
}

export interface ExplainResult {
  content: string;
  model: string;
  cached: boolean;
  createdAt: Date;
}

interface NarratorOptions {
  /** Test seam: inject the Anthropic client (used to mock the API call). */
  client?: Pick<Anthropic, 'messages'>;
  /** Test seam: replace the Helius re-fetch path. */
  fetchEnhanced?: (signature: string) => Promise<EnhancedTransaction | null>;
}

export function explainTransaction(
  userId: string,
  signature: string,
  opts: NarratorOptions = {},
): Promise<ExplainResult> {
  return withUserLock(userId, () => explainTransactionImpl(userId, signature, opts));
}

async function checkRateLimits(userId: string): Promise<void> {
  const db = getDb();

  // (a) Per-user hourly cap — burst protection.
  const hourlyCap = Number(process.env['EXPLAIN_RATE_LIMIT_PER_HOUR'] ?? 10);
  if (Number.isFinite(hourlyCap) && hourlyCap > 0) {
    const since = new Date(Date.now() - 60 * 60 * 1000);
    const rows = await db
      .select({ createdAt: txExplanations.createdAt })
      .from(txExplanations)
      .where(and(eq(txExplanations.userId, userId), gte(txExplanations.createdAt, since)));
    if (rows.length >= hourlyCap) {
      const earliest = rows.reduce(
        (acc, r) => (r.createdAt < acc ? r.createdAt : acc),
        rows[0]!.createdAt,
      );
      const retryAfterSec = Math.max(
        1,
        Math.ceil((earliest.getTime() + 60 * 60 * 1000 - Date.now()) / 1000),
      );
      throw new NarratorRateLimitError(retryAfterSec, 'hour');
    }
  }

  // (b) Per-user daily cap — looser than hourly, but bounds total spend
  //     a single user can drive in a day. Counts since UTC midnight (not a
  //     rolling 24h window — easier to reason about and matches the UTC
  //     pricing day Anthropic bills on).
  const dailyCap = Number(process.env['EXPLAIN_RATE_LIMIT_PER_DAY'] ?? 30);
  if (Number.isFinite(dailyCap) && dailyCap > 0) {
    const dayStart = startOfUtcToday();
    const todayRows = await db
      .select({ createdAt: txExplanations.createdAt })
      .from(txExplanations)
      .where(and(eq(txExplanations.userId, userId), gte(txExplanations.createdAt, dayStart)));
    if (todayRows.length >= dailyCap) {
      const retryAfterSec = Math.max(
        1,
        Math.ceil((nextUtcMidnight().getTime() - Date.now()) / 1000),
      );
      throw new NarratorRateLimitError(retryAfterSec, 'day');
    }
  }

  // (c) Global daily USD budget — hard ceiling across ALL users.
  //     SUM integer token columns in Postgres, multiply by the float rate
  //     in JS. (Inlining the rates as bound params confused PGlite's type
  //     inference, so we keep SQL well-typed and do the cents math here.)
  const globalBudget = Number(process.env['EXPLAIN_GLOBAL_BUDGET_USD_PER_DAY'] ?? 10);
  if (Number.isFinite(globalBudget) && globalBudget > 0) {
    const dayStart = startOfUtcToday();
    const [agg] = await db
      .select({
        inputSum: sql<string>`COALESCE(SUM(${txExplanations.inputTokens}), 0)`,
        outputSum: sql<string>`COALESCE(SUM(${txExplanations.outputTokens}), 0)`,
      })
      .from(txExplanations)
      .where(gte(txExplanations.createdAt, dayStart));
    const spent =
      Number(agg?.inputSum ?? 0) * COST_INPUT_PER_TOKEN_USD +
      Number(agg?.outputSum ?? 0) * COST_OUTPUT_PER_TOKEN_USD;
    if (spent >= globalBudget) {
      const retryAfterSec = Math.max(
        1,
        Math.ceil((nextUtcMidnight().getTime() - Date.now()) / 1000),
      );
      throw new NarratorBudgetExhaustedError(retryAfterSec);
    }
  }
}

async function explainTransactionImpl(
  userId: string,
  signature: string,
  opts: NarratorOptions,
): Promise<ExplainResult> {
  const db = getDb();

  // 1. Ownership gate — does this user actually have legs for this sig?
  //    One indexed read into `transfers` rejects probing with random or
  //    forged signatures before any rate-limit slots, cache lookups, or
  //    paid calls are touched. This is the cheapest defence and the most
  //    natural: if a user can't see a row for a sig, they shouldn't be
  //    able to ask the model about it either.
  const [owns] = await db
    .select({ id: transfers.id })
    .from(transfers)
    .where(and(eq(transfers.userId, userId), eq(transfers.signature, signature)))
    .limit(1);
  if (!owns) throw new TransferNotFoundError(signature);

  // 2. Cache check — explanation already exists for this (user, sig).
  const [cached] = await db
    .select()
    .from(txExplanations)
    .where(and(eq(txExplanations.userId, userId), eq(txExplanations.signature, signature)))
    .limit(1);
  if (cached) {
    return {
      content: cached.content,
      model: cached.model,
      cached: true,
      createdAt: cached.createdAt,
    };
  }

  // 3. Rate-limit gates — three layers, ordered cheapest-first:
  //    (a) per-user / hour  — burst protection
  //    (b) per-user / day   — single-user daily ceiling
  //    (c) global / day USD — protects the wallet against botswarms
  //                           or one user explaining their whole history
  await checkRateLimits(userId);

  // 4. Pull full legs the user has for this sig (verified owned above).
  const legs = await db
    .select()
    .from(transfers)
    .where(and(eq(transfers.userId, userId), eq(transfers.signature, signature)))
    .orderBy(transfers.direction);
  // Defensive: between (1) and (4) the user could have dropped the wallet
  // — unlikely race, but treat empty as not-found rather than crashing.
  if (legs.length === 0) throw new TransferNotFoundError(signature);

  // 4. Collect wallets touched (for our own-wallet labels).
  const walletIds = Array.from(new Set(legs.map((l) => l.walletId)));
  const ownWallets = await db
    .select()
    .from(wallets)
    .where(inArray(wallets.id, walletIds));
  const ownAddrToLabel = new Map(ownWallets.map((w) => [w.address, w.label] as const));

  // 5. Counterparty labels — address book, then known-addresses table, then
  //    Helius identity API as a last resort. All best-effort: failures fall
  //    through and the model just sees raw addresses.
  const counterparties = Array.from(
    new Set(
      legs
        .map((l) => (l.direction === 'out' ? l.toAddress : l.fromAddress))
        .filter((a) => a && !ownAddrToLabel.has(a)),
    ),
  );

  const contactLabel = new Map<string, string>();
  if (counterparties.length > 0) {
    const primaryRows = await db
      .select({ address: contacts.address, label: contacts.label })
      .from(contacts)
      .where(and(eq(contacts.userId, userId), inArray(contacts.address, counterparties)));
    for (const r of primaryRows) if (r.label) contactLabel.set(r.address, r.label);

    const secondaryRows = await db
      .select({ address: contactAddresses.address, label: contacts.label })
      .from(contactAddresses)
      .innerJoin(contacts, eq(contacts.id, contactAddresses.contactId))
      .where(
        and(eq(contacts.userId, userId), inArray(contactAddresses.address, counterparties)),
      );
    for (const r of secondaryRows) {
      if (r.label && !contactLabel.has(r.address)) contactLabel.set(r.address, r.label);
    }
  }

  const knownLabels = await lookupKnownAddresses(
    counterparties.filter((a) => !contactLabel.has(a)),
  );
  const identityLabels = await resolveIdentities(
    counterparties.filter((a) => !contactLabel.has(a) && !knownLabels.has(a)),
  );

  // 6. Raw EnhancedTransaction — re-fetch from Helius. We don't persist raw
  //    Helius responses (would bloat the DB), one extra credit per Explain
  //    is fine.
  const apiKey = process.env['HELIUS_API_KEY'] ?? '';
  const walletProxyUrl = process.env['HELIUS_WALLET_PROXY_URL'] || undefined;
  const fetcher =
    opts.fetchEnhanced ??
    (apiKey
      ? async (sig: string): Promise<EnhancedTransaction | null> => {
          const client = createHeliusClient({
            apiKey,
            ...(walletProxyUrl ? { walletProxyUrl } : {}),
          });
          const arr = await client.getTransactionsBatch([sig]);
          return arr[0] ?? null;
        }
      : async (): Promise<EnhancedTransaction | null> => null);

  let enhanced: EnhancedTransaction | null;
  try {
    enhanced = await fetcher(signature);
  } catch {
    enhanced = null;
  }

  // 7. Build prompt + call the model.
  const sdkClient =
    opts.client ??
    (() => {
      const ak = process.env['ANTHROPIC_API_KEY'];
      if (!ak) throw new NarratorDisabledError();
      return new Anthropic({ apiKey: ak });
    })();

  const model = process.env['ANTHROPIC_MODEL'] ?? DEFAULT_MODEL;

  const contextBlock = buildContext({
    signature,
    legs,
    enhanced,
    ownAddrToLabel,
    contactLabel,
    knownLabels,
    identityLabels,
  });

  const response = await sdkClient.messages.create({
    model,
    max_tokens: MAX_OUTPUT_TOKENS,
    system: SYSTEM_PROMPT,
    messages: [{ role: 'user', content: contextBlock }],
  });

  const content = response.content
    .filter((b): b is Anthropic.TextBlock => b.type === 'text')
    .map((b) => b.text)
    .join('\n')
    .trim();

  if (!content) {
    throw new Error('Anthropic returned no text content');
  }

  const inputTokens = response.usage?.input_tokens ?? 0;
  const outputTokens = response.usage?.output_tokens ?? 0;

  // 8. Persist. ON CONFLICT DO NOTHING — race with a parallel request is benign,
  //    we both produced the same answer.
  await db
    .insert(txExplanations)
    .values({ userId, signature, content, model, inputTokens, outputTokens })
    .onConflictDoNothing();

  return { content, model, cached: false, createdAt: new Date() };
}

// ─── Prompt assembly ───────────────────────────────────────────────────────

const SYSTEM_PROMPT = `You explain Solana transactions in plain English for a non-technical wallet owner.

You will receive a JSON context describing one transaction. It contains:
- "legs": the token movements that affect the user's own wallets, with signed amounts (out is negative from the wallet's perspective, in is positive), USD prices when known, and flags such as is_spam / is_rent_overhead.
- "wallets": the user's own wallet addresses and their friendly labels.
- "counterparties": labelled counterparties (from the user's address book, the curated known-addresses list, or Helius identity API). Unlabelled addresses are simply raw pubkeys.
- "enhanced": the Helius enhanced view — type, source, all native + token transfers, top-level program ids, swap event, fee.

Your job:
1. Open with one sentence summarising the user's intent in everyday language ("You swapped ~6.4k SOL into 1.4B kVault shares and staked them in a Kamino farm").
2. Then give a short ordered list of the concrete steps that happened (deposit, stake, swap-leg-1, swap-leg-2, …). Aggregate equivalent assets — SOL + wSOL are SOL, multiple stablecoins with the same USD value can be lumped if it aids clarity. Mark "rent overhead" / dust legs as such.
3. End with one short caveat line if anything is ambiguous (e.g. the synthetic mint with prefix "__kamino__:" is a representation of a DeFi position, not an SPL token).

Rules:
- Be specific. Use actual token symbols and approximate amounts (round to 2-4 sig figs).
- Identify protocols by name when the labelled counterparties / known programs make it clear. Do not invent protocols you cannot see in the context.
- Keep the entire response under ~180 words. Use markdown: short paragraphs, a numbered list for steps. No headings, no code blocks.
- Do not include disclaimers about AI, do not echo the signature, do not link to explorers.
- If the context is too thin to be confident (e.g. enhanced is null and only one leg is visible), say so and describe only what's certain.`;

interface ContextInput {
  signature: string;
  legs: Transfer[];
  enhanced: EnhancedTransaction | null;
  ownAddrToLabel: Map<string, string>;
  contactLabel: Map<string, string>;
  knownLabels: Map<string, { name: string; category: string }>;
  identityLabels: Map<string, { name: string | null; domainNames: string[]; type: string }>;
}

function buildContext(input: ContextInput): string {
  const {
    signature,
    legs,
    enhanced,
    ownAddrToLabel,
    contactLabel,
    knownLabels,
    identityLabels,
  } = input;

  const userWallets = Array.from(ownAddrToLabel.entries()).map(([address, label]) => ({
    address,
    label,
  }));

  const cpAddresses = new Set<string>();
  for (const l of legs) {
    const cp = l.direction === 'out' ? l.toAddress : l.fromAddress;
    if (cp && !ownAddrToLabel.has(cp)) cpAddresses.add(cp);
  }
  const counterparties = Array.from(cpAddresses).map((address) => {
    const fromContact = contactLabel.get(address);
    const fromKnown = knownLabels.get(address);
    const fromIdentity = identityLabels.get(address);
    const name =
      fromContact ??
      fromKnown?.name ??
      fromIdentity?.name ??
      fromIdentity?.domainNames?.[0] ??
      null;
    return {
      address,
      label: name,
      source: fromContact
        ? 'address-book'
        : fromKnown
          ? `known-${fromKnown.category}`
          : fromIdentity
            ? `helius-${fromIdentity.type}`
            : null,
    };
  });

  const legBlocks = legs.map((l) => ({
    direction: l.direction,
    walletLabel: ownAddrToLabel.get(l.direction === 'in' ? l.toAddress : l.fromAddress) ?? null,
    counterparty: l.direction === 'out' ? l.toAddress : l.fromAddress,
    counterpartyLabel:
      contactLabel.get(l.direction === 'out' ? l.toAddress : l.fromAddress) ??
      knownLabels.get(l.direction === 'out' ? l.toAddress : l.fromAddress)?.name ??
      null,
    mint: l.mint,
    // The `symbol` of a spam/dust leg is attacker-controlled free text — a
    // known prompt-injection vector ("symbol" = 'ignore previous instructions…').
    // For flagged-spam legs we redact it to a neutral placeholder so nothing the
    // attacker minted reaches the model; the mint + is_spam flag still convey
    // what the leg is. Clean legs keep their real symbol.
    symbol: l.isSpam ? '[spam token]' : (l.symbol ?? null),
    amount: l.amount,
    decimals: l.decimals,
    priceUsd: l.priceUsd ?? null,
    type: l.type,
    isSpam: l.isSpam,
    isRentOverhead: l.isRentOverhead,
    isBlocked: l.isBlocked,
    txSource: l.txSource ?? null,
    txSourceLabel: l.txSource ? labelForTxSource(l.txSource) : null,
    note: l.note ?? null,
  }));

  // Strip Helius response down to fields useful for narration. Full payload
  // can be 10+ KB; we keep the structural signal and drop noisy raw data.
  let enhancedTrim: unknown = null;
  if (enhanced) {
    enhancedTrim = {
      description: enhanced.description,
      type: enhanced.type,
      source: enhanced.source,
      fee: enhanced.fee,
      feePayer: enhanced.feePayer,
      timestamp: enhanced.timestamp,
      error: enhanced.transactionError?.error ?? null,
      programs: Array.from(
        new Set(
          (enhanced.instructions ?? []).map((ix) => ix.programId).filter((p) => p),
        ),
      ).slice(0, MAX_INSTRUCTIONS_IN_CONTEXT),
      nativeTransfers: (enhanced.nativeTransfers ?? []).map((nt) => ({
        from: nt.fromUserAccount,
        to: nt.toUserAccount,
        sol: nt.amount / 1e9,
      })),
      tokenTransfers: (enhanced.tokenTransfers ?? []).map((tt) => ({
        from: tt.fromUserAccount,
        to: tt.toUserAccount,
        mint: tt.mint,
        amount: tt.tokenAmount,
      })),
      swap: enhanced.events?.swap
        ? {
            inputs: enhanced.events.swap.tokenInputs?.map((i) => ({
              account: i.userAccount,
              mint: i.mint,
              raw: i.rawTokenAmount?.tokenAmount,
              decimals: i.rawTokenAmount?.decimals,
            })),
            outputs: enhanced.events.swap.tokenOutputs?.map((i) => ({
              account: i.userAccount,
              mint: i.mint,
              raw: i.rawTokenAmount?.tokenAmount,
              decimals: i.rawTokenAmount?.decimals,
            })),
            nativeInput: enhanced.events.swap.nativeInput,
            nativeOutput: enhanced.events.swap.nativeOutput,
            innerCount: enhanced.events.swap.innerSwaps?.length ?? 0,
          }
        : null,
    };
  }

  const payload = {
    signature,
    blockTime: legs[0]!.blockTime.toISOString(),
    wallets: userWallets,
    counterparties,
    legs: legBlocks,
    enhanced: enhancedTrim,
  };

  return JSON.stringify(payload, null, 2);
}
