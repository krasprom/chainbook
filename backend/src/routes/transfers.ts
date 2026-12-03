import { Router, Request, Response } from 'express';
import { z } from 'zod';
import {
  eq,
  ne,
  and,
  asc,
  desc,
  gte,
  lte,
  ilike,
  or,
  inArray,
  notInArray,
  sql,
  type SQL,
} from 'drizzle-orm';
import { getDb } from '../db/db.js';
import {
  transfers,
  wallets,
  contacts,
  contactAddresses,
  categoryAssignments,
  categories,
  categoryTrees,
  type Transfer,
} from '../db/schema.js';
import {
  compileRules,
  loadRulesFor,
  resolveGroupLabel,
} from '../services/rules.js';
import { lookupKnownAddresses } from '../services/known-addresses.js';
import { labelForTxSource } from '../lib/tx-source-labels.js';
import { epochForSlot } from '../lib/solana-epoch.js';
import { LEDGER_ONLY_HIDDEN_TYPES, SYSTEM_HIDDEN_TYPES } from '../lib/system-tx-types.js';
import { resolveIdentities } from '../services/identity.js';
import { USD_STABLE_MINTS, fetchCurrent } from '../adapters/prices.js';
import { explainTransaction } from '../services/tx-narrator.js';
import {
  requireUuidParam,
  optionalUuidQuery,
  optionalDateQuery,
  optionalDecimalQuery,
} from '../lib/validation.js';

const router = Router();

const createTransferSchema = z.object({
  blockchain: z.enum(['solana']).default('solana'),
  amount: z.string(),
  amountRaw: z.string().optional(),
  mint: z.string(),
  symbol: z.string().optional(),
  decimals: z.number().int().default(0),
  type: z.string().default('TRANSFER'),
  fromAddress: z.string(),
  toAddress: z.string(),
  signature: z.string().default(''),
  blockTime: z.string().optional(),
  priceUsd: z.string().optional(),
  walletId: z.string().uuid(),
  direction: z.enum(['in', 'out']),
});

const updateTransferSchema = z.object({
  visible: z.boolean().optional(),
  categoryIds: z.array(z.string().uuid()).optional(),
  note: z.string().max(500).nullable().optional(),
});

// ─── GET /api/transfers ─────────────────────────────────────────────────────

router.get('/', async (req: Request, res: Response) => {
  const userId = req.auth!.userId;
  // Cap page-size at 250: large enough for a dense ledger view, small enough
  // that the page render (and the per-page COUNT + identity resolution) stays
  // cheap. The old 1000 ceiling let one request pull + label 1000 rows.
  const page = Math.max(1, parseInt(req.query['page'] as string) || 1);
  const limit = Math.min(250, Math.max(1, parseInt(req.query['limit'] as string) || 50));
  // Bound the offset so a `page=99999999` request can't make Postgres scan +
  // discard tens of millions of rows. Past the ceiling there's no real data.
  const MAX_OFFSET = 1_000_000;
  const offset = (page - 1) * limit;
  if (offset > MAX_OFFSET) {
    res.status(400).json({ error: 'page out of range' });
    return;
  }
  const db = getDb();

  // Build WHERE from query params + enabled rules.
  const filters: (SQL | undefined)[] = [eq(transfers.userId, userId)];

  const q = req.query;
  // Validate params that flow into typed columns BEFORE building filters, so a
  // malformed value returns 400 instead of throwing deep in the pg driver.
  const dateFrom = optionalDateQuery(q['dateFrom'], 'dateFrom');
  // dateTo is an INCLUSIVE upper bound: snap a date-only value to end-of-day so
  // "up to the 30th" includes all of June 30 (else the whole last day drops).
  const dateTo = optionalDateQuery(q['dateTo'], 'dateTo', { endOfDayIfDateOnly: true });
  const walletIdFilter = optionalUuidQuery(q['walletId'], 'walletId');
  const validatorIdFilter = optionalUuidQuery(q['validatorId'], 'validatorId');
  const amountFrom = optionalDecimalQuery(q['amountFrom'], 'amountFrom');
  const amountTo = optionalDecimalQuery(q['amountTo'], 'amountTo');

  if (q['blockchain']) filters.push(eq(transfers.blockchain, q['blockchain'] as string));
  if (dateFrom) filters.push(gte(transfers.blockTime, dateFrom));
  if (dateTo) filters.push(lte(transfers.blockTime, dateTo));
  if (q['direction'] === 'in' || q['direction'] === 'out') {
    filters.push(eq(transfers.direction, q['direction']));
  }
  if (q['mint']) filters.push(eq(transfers.mint, q['mint'] as string));
  if (walletIdFilter) filters.push(eq(transfers.walletId, walletIdFilter));
  if (validatorIdFilter) {
    filters.push(
      inArray(
        transfers.walletId,
        db.select({ id: wallets.id }).from(wallets).where(and(eq(wallets.validatorId, validatorIdFilter), eq(wallets.userId, userId))),
      ),
    );
  }
  if (q['visible'] === 'true') filters.push(eq(transfers.visible, true));
  else if (q['visible'] === 'false') filters.push(eq(transfers.visible, false));
  if (q['type']) filters.push(eq(transfers.type, q['type'] as string));
  // Multi-type filter (CSV). Used by the redesigned filter bar; coexists
  // with the single-type query for backwards compat.
  if (typeof q['types'] === 'string' && q['types'].length > 0) {
    const list = (q['types'] as string).split(',').map((s) => s.trim()).filter(Boolean);
    if (list.length > 0) filters.push(inArray(transfers.type, list));
  }
  // Multi-select category filter (CSV). A transfer matches if it has any
  // assignment to one of the listed categories, OR — when the special
  // sentinel `__none__` appears in the list — has no category assignment
  // at all. Implemented as a sub-select against category_assignments so
  // we don't multiply rows in the main JOIN.
  if (typeof q['categoryIds'] === 'string' && q['categoryIds'].length > 0) {
    const raw = (q['categoryIds'] as string).split(',').map((s) => s.trim()).filter(Boolean);
    const wantsUnassigned = raw.includes('__none__');
    const realIds = raw.filter((s) => s !== '__none__');
    const branches: SQL[] = [];
    if (realIds.length > 0) {
      // Use Drizzle's inArray with a sub-select: it parameterises the
      // uuid list correctly. The earlier `= ANY(${list}::uuid[])` form
      // didn't bind the JS array as a Postgres array, so the filter
      // silently matched nothing.
      const matchingTransferIds = db
        .select({ id: categoryAssignments.transferId })
        .from(categoryAssignments)
        .where(inArray(categoryAssignments.categoryId, realIds));
      branches.push(inArray(transfers.id, matchingTransferIds) as SQL);
    }
    if (wantsUnassigned) {
      const assignedTransferIds = db
        .select({ id: categoryAssignments.transferId })
        .from(categoryAssignments);
      branches.push(notInArray(transfers.id, assignedTransferIds) as SQL);
    }
    if (branches.length === 1) filters.push(branches[0]!);
    else if (branches.length > 1) filters.push(or(...branches));
  }
  if (q['contactAddress']) {
    const addr = q['contactAddress'] as string;
    filters.push(or(eq(transfers.fromAddress, addr), eq(transfers.toAddress, addr)));
  }
  if (amountFrom !== undefined) filters.push(gte(transfers.amount, amountFrom));
  if (amountTo !== undefined) filters.push(lte(transfers.amount, amountTo));
  if (q['antiSpam'] === 'true') filters.push(eq(transfers.isSpam, false));
  // The block-list is hidden by default. Pass `hideBlocked=false` to see it.
  if (q['hideBlocked'] !== 'false') filters.push(eq(transfers.isBlocked, false));
  if (q['hideRentOverhead'] === 'true') {
    // The UI "System" toggle bundles two things: legs the sync pipeline
    // already tagged as `is_rent_overhead`, AND Helius types that are
    // pure plumbing (Address Lookup Table maintenance, Jito per-epoch housekeeping). See lib/system-tx-types.
    filters.push(eq(transfers.isRentOverhead, false));
    filters.push(notInArray(transfers.type, [...SYSTEM_HIDDEN_TYPES, ...LEDGER_ONLY_HIDDEN_TYPES]));
  }
  if (q['hideFee'] === 'true') filters.push(ne(transfers.type, 'FEE'));
  // SWAPs net to ~0 USD by construction (one mint out, ~equivalent USD in
  // a different mint) and are noisy in the leg-by-leg ledger; opt-in toggle.
  //
  // BUT: Helius re-types some INITIALIZE_ACCOUNT / DEPOSIT-shaped txs as
  // SWAP (e.g. ATA-creation that mints LST directly into a fresh ATA).
  // Those are economically *one-sided* — receive X with only a tiny rent
  // outflow, no equivalent symmetric leg. Hiding them as "swaps" loses
  // real deposit data the user needs.
  //
  // We define a SWAP as "symmetric" when each direction carries at least
  // one leg that is NOT a sub-cent native-SOL rent payment. This deliberately
  // does NOT rely on USD totals: long-tail mints (e.g. wFOGO, freshly-launched
  // tokens) have no DefiLlama price → Σ(in × price) = 0 and the old
  // `BOTH SIDES USD > $1` check would let a clean USDC↔wFOGO swap leak through.
  // Asymmetric LST deposit (55 JSOL in + 0.002 SOL rent out) still stays
  // visible: its only out-leg is native SOL ≤ 0.01, which doesn't count
  // as a real swap-leg.
  if (q['hideSwap'] === 'true') {
    // A SWAP is "symmetric" (and hidden) when its signature has a real leg in
    // BOTH directions — where "real" excludes sub-cent native-SOL rent. We
    // rewrite the old GROUP BY/HAVING + notInArray(subquery) as a correlated
    // NOT EXISTS antijoin: keep a row when it isn't a SWAP, OR it lacks a
    // real in-leg, OR it lacks a real out-leg. (Equivalent: an asymmetric LST
    // deposit — 55 JSOL in + 0.002 SOL rent out — has no real out-leg, so it
    // stays visible.) The antijoin lets Postgres short-circuit per signature
    // instead of materialising every symmetric-swap signature first.
    const realLeg = (dir: 'in' | 'out') => sql`
      EXISTS (
        SELECT 1 FROM ${transfers} sw
        WHERE sw.signature = ${transfers.signature}
          AND sw.user_id = ${transfers.userId}
          AND sw.direction = ${dir}
          AND NOT (sw.mint = 'So11111111111111111111111111111111111111111' AND sw.amount <= 0.01)
      )`;
    filters.push(
      or(
        ne(transfers.type, 'SWAP'),
        sql`NOT (${realLeg('in')} AND ${realLeg('out')})`,
      ) as SQL,
    );
  }
  if (q['search']) {
    const term = `%${q['search']}%`;
    filters.push(
      or(
        ilike(transfers.signature, term),
        ilike(transfers.fromAddress, term),
        ilike(transfers.toAddress, term),
        ilike(transfers.note, term),
      ),
    );
  }

  const enabledRules = await loadRulesFor(userId);
  const compiled = compileRules(enabledRules);
  filters.push(...compiled.filters);

  const where = and(...filters);

  // Count total. COUNT(*) over the filtered ledger is the most expensive part
  // of a page render and it's invariant across pages of the SAME filter — so
  // the client omits it (skipCount=1) when paging within an unchanged filter
  // and reuses the total it already holds. We signal "not computed" with null
  // so the client knows to keep its cached value rather than treat 0 as real.
  const skipCount = q['skipCount'] === '1';
  let total: number | null = null;
  if (!skipCount) {
    const [counter] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(transfers)
      .where(where);
    total = counter?.count ?? 0;
  }

  // Sum-of-everything-filtered footer: shown whenever the user narrowed to a
  // single asset (mint). Without a mint filter the sum mixes different
  // tokens and is meaningless.
  //
  // USD valuation uses the CURRENT spot price (DefiLlama, 5-min cache),
  // not per-row historical prices. Per-row historical was unusable: ~95%
  // of token-transfer rows have NULL price_usd (DefiLlama coverage is
  // patchy for long-tail mints + early-history backfill is incomplete),
  // and SUM(amount * priceUsd) silently drops every NULL term — turning
  // a real $26k into a misleading $2.6k for a JSOL example. Current-spot
  // is also what the user usually wants ("what's this asset worth to me
  // today across these filters"); historical is a niche secondary view.
  let totals: { amount: string; valueUsd: number; symbol: string | null; decimals: number } | null = null;
  const mintFilter = q['mint'];
  if (typeof mintFilter === 'string' && mintFilter.length > 0) {
    const [agg] = await db
      .select({
        amount:
          sql<string>`COALESCE(SUM(${transfers.amount} * CASE ${transfers.direction} WHEN 'in' THEN 1 ELSE -1 END)::text, '0')`,
        symbol:
          sql<string | null>`(array_agg(${transfers.symbol} ORDER BY ${transfers.blockTime} DESC) FILTER (WHERE ${transfers.symbol} IS NOT NULL))[1]`,
        decimals: sql<number>`COALESCE(MAX(${transfers.decimals})::int, 0)`,
      })
      .from(transfers)
      .where(where);
    if (agg) {
      const netAmount = Number(agg.amount);
      let priceUsd = USD_STABLE_MINTS.has(mintFilter) ? 1 : 0;
      if (!USD_STABLE_MINTS.has(mintFilter)) {
        try {
          const r = await fetchCurrent([mintFilter]);
          priceUsd = r.prices.get(mintFilter) ?? 0;
        } catch {
          // DefiLlama failure: keep priceUsd = 0; UI shows $0 alongside the
          // (correct) native-unit total. Better than blocking the page.
        }
      }
      totals = {
        amount: agg.amount,
        valueUsd: netAmount * priceUsd,
        symbol: agg.symbol,
        decimals: agg.decimals,
      };
    }
  }

  // Fetch page (join wallets to surface label/color in the listing).
  const rows = await db
    .select({
      transfer: transfers,
      walletLabel: wallets.label,
      walletColor: wallets.color,
    })
    .from(transfers)
    .leftJoin(wallets, eq(wallets.id, transfers.walletId))
    .where(where)
    // Tie-break by signature + id so all legs of one transaction sit
    // contiguously even when their block_time is identical (it always is —
    // a transaction is atomic). Without this, Postgres returns equal-time
    // rows in physical heap order, which can interleave legs of different
    // signatures and break the SWAP / flash-loan net-collapse on the
    // frontend, since that logic groups *consecutive* same-signature rows.
    .orderBy(desc(transfers.blockTime), desc(transfers.signature), asc(transfers.id))
    .limit(limit)
    .offset(offset);

  // Resolve a label for every counterparty on this page.
  // Priority: own wallet (account config) → user's Address Book → system-curated
  // known addresses → Helius identity → null.
  const cpAddresses = new Set<string>();
  for (const { transfer: t } of rows) {
    cpAddresses.add(t.direction === 'in' ? t.fromAddress : t.toAddress);
  }
  const walletLabels = new Map<string, string>();
  const walletColors = new Map<string, string | null>();
  const contactLabels = new Map<string, string>();
  const knownLabels = new Map<string, string>();
  const identityRecords = new Map<string, { name: string | null; category: string | null; domainNames: string[] }>();
  if (cpAddresses.size > 0) {
    const list = [...cpAddresses];
    // Own wallets first: a counterparty that IS one of the user's configured
    // accounts is unambiguous — show that account's label (a self-transfer to
    // "Cold storage" beats any address-book guess).
    const ownRows = await db
      .select({ address: wallets.address, label: wallets.label, color: wallets.color })
      .from(wallets)
      .where(and(eq(wallets.userId, userId), inArray(wallets.address, list)));
    for (const w of ownRows) {
      walletLabels.set(w.address, w.label);
      walletColors.set(w.address, w.color);
    }

    const contactRows = await db
      .select({ address: contacts.address, label: contacts.label })
      .from(contacts)
      .where(and(eq(contacts.userId, userId), inArray(contacts.address, list)));
    for (const c of contactRows) contactLabels.set(c.address, c.label);
    // Also pick up contacts whose match is on an additional address.
    const extraRows = await db
      .select({ address: contactAddresses.address, label: contacts.label })
      .from(contactAddresses)
      .innerJoin(contacts, eq(contacts.id, contactAddresses.contactId))
      .where(and(eq(contacts.userId, userId), inArray(contactAddresses.address, list)));
    for (const e of extraRows) {
      if (!contactLabels.has(e.address)) contactLabels.set(e.address, e.label);
    }

    // Own wallets and contacts both short-circuit the remote lookups below.
    const unresolved = list.filter((a) => !walletLabels.has(a) && !contactLabels.has(a));
    if (unresolved.length > 0) {
      const known = await lookupKnownAddresses(unresolved);
      for (const [addr, info] of known) knownLabels.set(addr, info.name);

      // For addresses we still don't have a label for, try Helius identity
      // (CEX / protocol catalog + .sol/ANS domain resolution). 24h cache.
      const stillUnresolved = unresolved.filter((a) => !knownLabels.has(a));
      if (stillUnresolved.length > 0) {
        const ids = await resolveIdentities(stillUnresolved);
        for (const [addr, rec] of ids) {
          identityRecords.set(addr, {
            name: rec.name ?? rec.domainNames[0] ?? null,
            category: rec.category,
            domainNames: rec.domainNames,
          });
        }
      }
    }
  }

  // Fetch category assignments for these transfers
  const transferIds = rows.map((r) => r.transfer.id);
  const categoriesMap = new Map<
    string,
    Array<{ id: string; name: string; treeName: string }>
  >();
  if (transferIds.length > 0) {
    const cats = await db
      .select({
        transferId: categoryAssignments.transferId,
        categoryId: categories.id,
        categoryName: categories.name,
        treeName: categoryTrees.name,
      })
      .from(categoryAssignments)
      .innerJoin(categories, eq(categories.id, categoryAssignments.categoryId))
      .innerJoin(categoryTrees, eq(categoryTrees.id, categories.treeId))
      .where(inArray(categoryAssignments.transferId, transferIds));
    for (const row of cats) {
      const arr = categoriesMap.get(row.transferId) ?? [];
      arr.push({ id: row.categoryId, name: row.categoryName, treeName: row.treeName });
      categoriesMap.set(row.transferId, arr);
    }
  }

  res.json({
    data: rows.map(({ transfer: t, walletLabel, walletColor }) => {
      const cp = t.direction === 'in' ? t.fromAddress : t.toAddress;
      // Priority: user contact → curated known address → tx.source from
      // Helius (catches Jupiter/Raydium/Pumpfun PDAs that are too numerous
      // to seed individually) → null (UI shows raw address).
      // We surface the *kind* alongside the label so the UI can decide
      // whether the label is address-specific (contact/known — keep it
      // even on per-leg rows of an expanded swap) or transaction-level
      // (tx_source — same string on every leg, drop it on expanded legs
      // and show the raw address instead).
      let label: string | null = null;
      let labelKind: 'wallet' | 'contact' | 'known' | 'identity' | 'tx_source' | null = null;
      const walletLbl = walletLabels.get(cp);
      const contactLabel = contactLabels.get(cp);
      const knownLabel = knownLabels.get(cp);
      const identity = identityRecords.get(cp);
      const sourceLabel = labelForTxSource(t.txSource);
      if (walletLbl) {
        label = walletLbl;
        labelKind = 'wallet';
      } else if (contactLabel) {
        label = contactLabel;
        labelKind = 'contact';
      } else if (knownLabel) {
        label = knownLabel;
        labelKind = 'known';
      } else if (identity?.name) {
        label = identity.name;
        labelKind = 'identity';
      } else if (sourceLabel) {
        label = sourceLabel;
        labelKind = 'tx_source';
      }
      return toPublic(
        t,
        categoriesMap.get(t.id) ?? [],
        resolveGroupLabel(compiled.groups, t.type),
        walletLabel,
        walletColor,
        label,
        labelKind,
        identity?.domainNames[0] ?? null,
        labelKind === 'wallet' ? walletColors.get(cp) ?? null : null,
      );
    }),
    total,
    page,
    limit,
    totals,
  });
});

// ─── GET /api/transfers/stats ───────────────────────────────────────────────

router.get('/stats', async (req: Request, res: Response) => {
  const userId = req.auth!.userId;
  const db = getDb();
  const [total] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(transfers)
    .where(eq(transfers.userId, userId));
  const [visible] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(transfers)
    .where(and(eq(transfers.userId, userId), eq(transfers.visible, true)));
  res.json({
    total: total?.count ?? 0,
    visible: visible?.count ?? 0,
  });
});

// ─── POST /api/transfers (manual entry) ─────────────────────────────────────

router.post('/', async (req: Request, res: Response) => {
  try {
    const userId = req.auth!.userId;
    const body = createTransferSchema.parse(req.body);
    const db = getDb();

    const [wallet] = await db
      .select({ id: wallets.id })
      .from(wallets)
      .where(and(eq(wallets.id, body.walletId), eq(wallets.userId, userId)));
    if (!wallet) {
      res.status(404).json({ error: 'Wallet not found' });
      return;
    }

    const [transfer] = await db
      .insert(transfers)
      .values({
        userId,
        walletId: body.walletId,
        signature: body.signature || `manual-${Date.now()}`,
        blockTime: body.blockTime ? new Date(body.blockTime) : new Date(),
        direction: body.direction,
        fromAddress: body.fromAddress,
        toAddress: body.toAddress,
        mint: body.mint,
        symbol: body.symbol ?? null,
        amount: body.amount,
        amountRaw: body.amountRaw ?? body.amount,
        decimals: body.decimals,
        type: body.type,
        priceUsd: body.priceUsd ?? null,
        isManual: true,
        blockchain: body.blockchain,
        source: 'manual',
      })
      .returning();
    if (!transfer) {
      res.status(500).json({ error: 'Failed to create transfer' });
      return;
    }
    res.status(201).json(toPublic(transfer, []));
  } catch (err) {
    if (err instanceof z.ZodError) {
      res.status(400).json({ error: 'Validation failed', details: err.errors });
      return;
    }
    console.error('Create transfer error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ─── PUT /api/transfers/:id ─────────────────────────────────────────────────

router.put('/:id', async (req: Request, res: Response) => {
  try {
    const userId = req.auth!.userId;
    const body = updateTransferSchema.parse(req.body);
    const transferId = requireUuidParam(req.params['id']);
    const db = getDb();

    // Ownership gate FIRST: resolve the transfer scoped to this user and 404
    // before mutating anything. Otherwise the categoryIds branch below could
    // delete/insert category_assignments on another user's transfer (IDOR).
    const [owned] = await db
      .select({ id: transfers.id })
      .from(transfers)
      .where(and(eq(transfers.id, transferId), eq(transfers.userId, userId)));
    if (!owned) {
      res.status(404).json({ error: 'Transfer not found' });
      return;
    }

    // Every supplied categoryId must belong to the caller — never attach a
    // foreign category whose name would then surface in the user's responses.
    // Categories are scoped via their tree's user_id.
    if (body.categoryIds !== undefined && body.categoryIds.length > 0) {
      const ownedCats = await db
        .select({ id: categories.id })
        .from(categories)
        .innerJoin(categoryTrees, eq(categoryTrees.id, categories.treeId))
        .where(and(eq(categoryTrees.userId, userId), inArray(categories.id, body.categoryIds)));
      if (ownedCats.length !== body.categoryIds.length) {
        res.status(400).json({ error: 'Unknown category' });
        return;
      }
    }

    // Coalesce visible + note updates into a single statement so we don't
    // hit the DB twice per save.
    const fieldUpdates: Partial<typeof transfers.$inferInsert> = {};
    if (body.visible !== undefined) fieldUpdates.visible = body.visible;
    if (body.note !== undefined) fieldUpdates.note = body.note?.trim() || null;
    if (Object.keys(fieldUpdates).length > 0) {
      await db
        .update(transfers)
        .set(fieldUpdates)
        .where(and(eq(transfers.id, transferId), eq(transfers.userId, userId)));
    }

    if (body.categoryIds !== undefined) {
      await db
        .delete(categoryAssignments)
        .where(eq(categoryAssignments.transferId, transferId));
      for (const catId of body.categoryIds) {
        await db
          .insert(categoryAssignments)
          .values({ transferId, categoryId: catId })
          .onConflictDoNothing({
            target: [categoryAssignments.transferId, categoryAssignments.categoryId],
          });
      }
    }

    const [transfer] = await db
      .select()
      .from(transfers)
      .where(and(eq(transfers.id, transferId), eq(transfers.userId, userId)));
    if (!transfer) {
      res.status(404).json({ error: 'Transfer not found' });
      return;
    }

    // Counterparty propagation: when the user assigns categories to a
    // simple TRANSFER row with a non-SWAP counterparty, mirror those
    // category assignments onto every other TRANSFER between the same
    // user and the same external address. Idempotent — only ADDs the
    // chosen categories (siblings can keep any extras the user has
    // manually set on them). Skipped for clears (categoryIds=[]) and
    // for SWAP / FLASH_* / etc. where 'counterparty' is a router PDA
    // and propagation would mis-categorise the user's whole DEX flow.
    if (
      body.categoryIds !== undefined &&
      body.categoryIds.length > 0 &&
      transfer.type === 'TRANSFER'
    ) {
      const cp = transfer.direction === 'in' ? transfer.fromAddress : transfer.toAddress;
      if (cp) {
        const siblings = await db
          .select({ id: transfers.id })
          .from(transfers)
          .where(and(
            eq(transfers.userId, userId),
            ne(transfers.id, transferId),
            eq(transfers.type, 'TRANSFER'),
            or(
              and(eq(transfers.direction, 'in'),  eq(transfers.fromAddress, cp)),
              and(eq(transfers.direction, 'out'), eq(transfers.toAddress, cp)),
            ),
          ));
        if (siblings.length > 0) {
          const rows = siblings.flatMap((s) =>
            body.categoryIds!.map((catId) => ({ transferId: s.id, categoryId: catId })),
          );
          await db
            .insert(categoryAssignments)
            .values(rows)
            .onConflictDoNothing({
              target: [categoryAssignments.transferId, categoryAssignments.categoryId],
            });
        }
      }
    }

    const cats = await db
      .select({
        categoryId: categories.id,
        categoryName: categories.name,
        treeName: categoryTrees.name,
      })
      .from(categoryAssignments)
      .innerJoin(categories, eq(categories.id, categoryAssignments.categoryId))
      .innerJoin(categoryTrees, eq(categoryTrees.id, categories.treeId))
      .where(eq(categoryAssignments.transferId, transferId));

    res.json(
      toPublic(
        transfer,
        cats.map((c) => ({ id: c.categoryId, name: c.categoryName, treeName: c.treeName })),
      ),
    );
  } catch (err) {
    if (err instanceof z.ZodError) {
      res.status(400).json({ error: 'Validation failed', details: err.errors });
      return;
    }
    console.error('Update transfer error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ─── POST /api/transfers/:signature/explain ─────────────────────────────────
//
// On-demand AI explanation of a transaction. Heavy + paid path — frontend
// shows a loading state, then renders markdown. Cached per (user, signature)
// inside the service. The cache is effectively permanent: no regenerate
// surface exposed to users (deliberate — prevents wasting Anthropic credits
// re-explaining the same sig).

router.post('/:signature/explain', async (req: Request, res: Response) => {
  const userId = req.auth!.userId;
  const signature = req.params['signature']!;
  // Solana signatures are 64 raw bytes → 86-88 base58 chars. Anything outside
  // ~64..96 is junk — reject early so we don't burn a Helius credit.
  if (signature.length < 64 || signature.length > 96) {
    res.status(400).json({ error: 'Invalid signature' });
    return;
  }
  try {
    const result = await explainTransaction(userId, signature);
    res.json(result);
  } catch (err) {
    const e = err as Error;
    if (e.name === 'NarratorDisabledError') {
      res.status(503).json({ error: 'AI explanations are not configured on this server' });
      return;
    }
    if (e.name === 'NarratorRateLimitError') {
      const ex = e as unknown as { retryAfterSec: number; scope: 'hour' | 'day' };
      res.setHeader('Retry-After', String(ex.retryAfterSec));
      res.status(429).json({
        error:
          ex.scope === 'day'
            ? 'Daily limit reached. Try again tomorrow.'
            : 'Hourly limit reached.',
        retryAfterSec: ex.retryAfterSec,
        scope: ex.scope,
      });
      return;
    }
    if (e.name === 'NarratorBudgetExhaustedError') {
      const retryAfter = (e as unknown as { retryAfterSec: number }).retryAfterSec;
      res.setHeader('Retry-After', String(retryAfter));
      res.status(429).json({
        error: "Today's AI budget for everyone is used up. Try again tomorrow.",
        retryAfterSec: retryAfter,
        scope: 'budget',
      });
      return;
    }
    if (e.name === 'TransferNotFoundError') {
      res.status(404).json({ error: 'Transaction not found in your data' });
      return;
    }
    console.error('Explain transfer error:', err);
    res.status(500).json({ error: 'Failed to generate explanation' });
  }
});

// ─── Helpers ────────────────────────────────────────────────────────────────

function toPublic(
  t: Transfer,
  categoriesList: Array<{ id: string; name: string; treeName: string }>,
  groupLabel: string | null = null,
  walletLabel: string | null = null,
  walletColor: string | null = null,
  counterpartyLabel: string | null = null,
  counterpartyLabelKind: 'wallet' | 'contact' | 'known' | 'identity' | 'tx_source' | null = null,
  counterpartyDomain: string | null = null,
  counterpartyColor: string | null = null,
) {
  return {
    id: t.id,
    walletId: t.walletId,
    walletLabel,
    walletColor,
    counterpartyLabel,
    counterpartyLabelKind,
    counterpartyDomain,
    counterpartyColor,
    signature: t.signature,
    blockTime: t.blockTime instanceof Date ? t.blockTime.toISOString() : t.blockTime,
    direction: t.direction,
    fromAddress: t.fromAddress,
    toAddress: t.toAddress,
    mint: t.mint,
    symbol: t.symbol,
    amount: t.amount,
    amountRaw: t.amountRaw,
    decimals: t.decimals,
    type: t.type,
    priceUsd: t.priceUsd,
    visible: t.visible,
    isManual: t.isManual,
    isSpam: t.isSpam,
    spamReason: t.spamReason,
    isBlocked: t.isBlocked,
    isRentOverhead: t.isRentOverhead,
    note: t.note,
    blockchain: t.blockchain,
    categories: categoriesList,
    groupLabel,
    txSource: t.txSource ?? null,
    epoch: t.epoch ?? (t.slot != null ? epochForSlot(Number(t.slot)) : null),
  };
}

export default router;
