// Tax-export endpoint. Thin: validate (zod) → pick formatter → extract → stream
// CSV. All business logic lives in services/tax-export/*.
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { and, eq, inArray, isNull, isNotNull, ne, gte, lt, asc, sql } from 'drizzle-orm';
import { getDb } from '../db/db.js';
import { wallets, transfers } from '../db/schema.js';
import { extract } from '../services/tax-export/extract.js';
import { getFormatter, FORMAT_IDS, GAINS_FORMATTERS } from '../services/tax-export/formats/registry.js';
import { toCsv } from '../services/tax-export/csv.js';
import { resolveTransferPrices, resolveTransferPricesBulk } from '../services/price-backfill.js';
import { runGains } from '../services/tax-export/gains.js';
import { heavyLimiter } from '../middleware/rate-limit.js';
import { withUserLock } from '../lib/user-lock.js';

const router = Router();

const querySchema = z
  .object({
    format: z.string().default('koinly'),
    year: z.coerce.number().int().min(2009).max(2100).optional(),
    from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'from must be YYYY-MM-DD').optional(),
    to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'to must be YYYY-MM-DD').optional(),
    walletIds: z.string().optional(),
    caveats: z.string().optional(),
    untrackedOut: z.enum(['migrate', 'dispose']).default('migrate'),
    untrackedIn: z.enum(['zero', 'fmv']).default('zero'),
    // Opt-in "Wallet" column on per-wallet gains exports (US 8949). '1' = on.
    walletColumn: z.string().optional(),
  })
  .refine((q) => !(q.year !== undefined && (q.from !== undefined || q.to !== undefined)), {
    message: 'Specify either `year` or `from`/`to`, not both.',
  });

router.get('/jurisdictions', (_req: Request, res: Response) => {
  res.json({
    jurisdictions: GAINS_FORMATTERS.map((f) => ({
      id: f.id,
      label: f.jurisdiction.label,
      enabled: f.jurisdiction.enabled,
    })),
  });
});

const missingPricesSchema = z
  .object({
    year: z.coerce.number().int().min(2009).max(2100).optional(),
    from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    walletIds: z.string().optional(),
  })
  .refine((q) => !(q.year !== undefined && (q.from !== undefined || q.to !== undefined)), {
    message: 'Specify either `year` or `from`/`to`, not both.',
  });

// One row per (signature, mint) of the user's UNPRICED, RESOLVABLE transfers
// (price_usd NULL, not spam/blocked, has a symbol). Single source of truth for
// the above-tabs Missing-Prices banner — pipeline-agnostic (independent of
// CSV-extract and gains-FIFO), so the same set drives Pull all for both tabs.
router.get('/missing-prices', async (req: Request, res: Response) => {
  const userId = req.auth!.userId;
  const parsed = missingPricesSchema.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: 'Validation failed', details: parsed.error.errors });
    return;
  }
  const q = parsed.data;

  let from: Date | undefined;
  let to: Date | undefined;
  if (q.year !== undefined) {
    from = new Date(Date.UTC(q.year, 0, 1));
    to = new Date(Date.UTC(q.year + 1, 0, 1));
  } else if (q.from !== undefined || q.to !== undefined) {
    from = q.from ? new Date(q.from) : undefined;
    let toDate: Date | undefined = q.to ? new Date(q.to) : undefined;
    if ((from && Number.isNaN(from.getTime())) || (toDate && Number.isNaN(toDate.getTime()))) {
      res.status(400).json({ error: 'Invalid date in `from`/`to`.' });
      return;
    }
    if (toDate) toDate = new Date(Date.UTC(toDate.getUTCFullYear(), toDate.getUTCMonth(), toDate.getUTCDate() + 1));
    to = toDate;
  }

  try {
    const db = getDb();
    let walletIds: string[] | undefined;
    if (q.walletIds) {
      walletIds = q.walletIds.split(',').map((s) => s.trim()).filter(Boolean);
      if (walletIds.length > 0) {
        const owned = await db
          .select({ id: wallets.id })
          .from(wallets)
          .where(and(eq(wallets.userId, userId), inArray(wallets.id, walletIds)));
        if (owned.length !== walletIds.length) {
          res.status(403).json({ error: 'One or more wallets do not belong to you.' });
          return;
        }
      }
    }

    // Built once, reused by the targets + sample queries. Symbol-less rows
    // (a bare mint isn't resolvable) are excluded at the SQL level so the
    // distinct target set is exactly the resolvable pull list.
    const where = [
      eq(transfers.userId, userId),
      isNull(transfers.priceUsd),
      eq(transfers.isSpam, false),
      eq(transfers.isBlocked, false),
      isNotNull(transfers.symbol),
      ne(sql`trim(${transfers.symbol})`, ''),
    ];
    if (walletIds && walletIds.length > 0) where.push(inArray(transfers.walletId, walletIds));
    if (from) where.push(gte(transfers.blockTime, from));
    if (to) where.push(lt(transfers.blockTime, to));

    const whereClause = and(...where);

    // Full, UNCAPPED list of resolvable pull-targets: every distinct
    // (signature, mint) matching whereClause (symbol-non-empty is already in
    // whereClause). Materialized into JS so "Pull all" pulls everything, not
    // just the 500-row preview — a deliberate memory tradeoff (~tens of
    // thousands of small {signature, mint} ≈ a couple MB). count = targets.length.
    const targets = await db
      .selectDistinct({ signature: transfers.signature, mint: transfers.mint })
      .from(transfers)
      .where(whereClause);
    const count = targets.length;

    const SAMPLE = 500;
    // A single (signature, mint) can span a handful of legs, so over-fetch ~3×
    // the sample cap to comfortably yield SAMPLE distinct pairs after dedup.
    // The sample is an explicitly capped preview; only `count` must be exact.
    const sampleRows = await db
      .select({
        signature: transfers.signature,
        mint: transfers.mint,
        symbol: transfers.symbol,
        amount: transfers.amount,
        blockTime: transfers.blockTime,
      })
      .from(transfers)
      .where(whereClause)
      .orderBy(asc(transfers.blockTime), asc(transfers.signature))
      .limit(SAMPLE * 3);

    const seen = new Map<string, { signature: string; mint: string; symbol: string; amount: string; date: string }>();
    for (const r of sampleRows) {
      const sym = r.symbol?.trim();
      if (!sym) continue;
      const key = `${r.signature}|${r.mint}`;
      if (seen.has(key)) continue;
      seen.set(key, {
        signature: r.signature,
        mint: r.mint,
        symbol: sym,
        amount: r.amount,
        date: r.blockTime instanceof Date ? r.blockTime.toISOString() : new Date(r.blockTime as unknown as string).toISOString(),
      });
      if (seen.size >= SAMPLE) break;
    }

    res.json({ count, targets, sample: [...seen.values()] });
  } catch (err) {
    console.error('Missing-prices probe error:', err);
    res.status(500).json({ error: 'Failed to probe missing prices' });
  }
});

router.get('/export', heavyLimiter, async (req: Request, res: Response) => {
  const userId = req.auth!.userId;
  const parsed = querySchema.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: 'Validation failed', details: parsed.error.errors });
    return;
  }
  const q = parsed.data;

  const formatter = getFormatter(q.format);
  if (!formatter) {
    res.status(400).json({ error: `Unknown format. Available: ${FORMAT_IDS.join(', ')}` });
    return;
  }
  // Resolve period.
  let from: Date | undefined;
  let to: Date | undefined;
  let range = 'all';
  if (q.year !== undefined) {
    from = new Date(Date.UTC(q.year, 0, 1));
    to = new Date(Date.UTC(q.year + 1, 0, 1));
    range = String(q.year);
  } else if (q.from !== undefined || q.to !== undefined) {
    from = q.from ? new Date(q.from) : undefined;
    let toDate: Date | undefined = q.to ? new Date(q.to) : undefined;
    if ((from && Number.isNaN(from.getTime())) || (toDate && Number.isNaN(toDate.getTime()))) {
      res.status(400).json({ error: 'Invalid date in `from`/`to`.' });
      return;
    }
    // `to` is inclusive of the whole selected day: advance to next-day UTC
    // midnight so the exclusive `lt` filter keeps every tx on that date.
    if (toDate) {
      toDate = new Date(Date.UTC(toDate.getUTCFullYear(), toDate.getUTCMonth(), toDate.getUTCDate() + 1));
    }
    to = toDate;
    range = `${q.from ?? 'start'}_${q.to ?? 'end'}`;
  }

  try {
    // Resolve + authorize wallets.
    const db = getDb();
    let walletIds: string[] | undefined;
    let label = 'all';
    if (q.walletIds) {
      walletIds = q.walletIds.split(',').map((s) => s.trim()).filter(Boolean);
      if (walletIds.length > 0) {
        const owned = await db
          .select({ id: wallets.id, label: wallets.label })
          .from(wallets)
          .where(and(eq(wallets.userId, userId), inArray(wallets.id, walletIds)));
        if (owned.length !== walletIds.length) {
          res.status(403).json({ error: 'One or more wallets do not belong to you.' });
          return;
        }
        if (owned.length === 1) label = owned[0]!.label.replace(/[^\w.-]+/g, '_');
      }
    } else {
      // No walletIds specified — look up user's wallets to auto-label when there's exactly one.
      const userWallets = await db
        .select({ id: wallets.id, label: wallets.label })
        .from(wallets)
        .where(eq(wallets.userId, userId));
      if (userWallets.length === 1) label = userWallets[0]!.label.replace(/[^\w.-]+/g, '_');
    }

    range = range.replace(/[^\w.-]+/g, '_');

    if (formatter.pipeline === 'gains') {
      if (!formatter.jurisdiction.enabled || (formatter.matcher !== 'fifo' && formatter.matcher !== 'section104')) {
        res.status(501).json({ error: `not_implemented: ${formatter.jurisdiction.label}` });
        return;
      }
      const { disposals, caveats } = await runGains(
        userId,
        formatter.scope,
        formatter.matcher,
        { walletIds, from, to },
        { untrackedOut: q.untrackedOut, untrackedIn: q.untrackedIn },
      );
      if (q.caveats === '1') {
        // Don't ship every caveat (a wallet can have tens of thousands of
        // $0-basis rows). Return full COUNTS + a capped sample per bucket the
        // UI surfaces; the user downloads the CSV for the complete set.
        const SAMPLE = 500;
        const zb = caveats.filter((c) => c.kind === 'zero_basis' || c.kind === 'lot_underflow');
        const mp = caveats.filter((c) => c.kind === 'missing_proceeds');
        // Of the $0-basis rows, the ones a DefiLlama price backfill can fix are
        // exactly the zero_basis caveats that carry a symbol (resolvable). The
        // rest (lot_underflow, or symbol-less) are history gaps that only a
        // deeper re-sync resolves — so the UI can split "fixable / deeper sync".
        // resolvableCount counts resolvable caveats (one per leg); targets dedups
        // by (signature, mint). They match unless one tx touches a mint twice —
        // then targets is smaller (one price pull fixes all its legs), which is
        // the more accurate "number of pulls" for the button.
        const zbResolvable = zb.filter((c) => c.kind === 'zero_basis' && c.resolvable).length;
        // Same split for missing-proceeds: resolvable = has a symbol (price can
        // be pulled); the rest are symbol-less mints a backfill can't price.
        const mpResolvable = mp.filter((c) => c.resolvable).length;
        // Full, deduped (signature, mint) pull-targets per bucket — the resolvable
        // caveats a DefiLlama backfill can fix. zero_basis only (lot_underflow is
        // never resolvable, so excluded — consistent with resolvableCount).
        const pullTargets = <T extends { resolvable?: boolean; txHash?: string; mint?: string }>(
          caveats: T[],
          predicate: (c: T) => boolean,
        ): Array<{ signature: string; mint: string }> => {
          const seen = new Map<string, { signature: string; mint: string }>();
          for (const c of caveats) {
            if (!predicate(c) || !c.resolvable || !c.txHash || !c.mint) continue;
            const key = `${c.txHash}|${c.mint}`;
            if (seen.has(key)) continue;
            seen.set(key, { signature: c.txHash, mint: c.mint });
          }
          return [...seen.values()];
        };
        res.json({
          zeroBasis: {
            count: zb.length,
            resolvableCount: zbResolvable,
            sample: zb.slice(0, SAMPLE),
            targets: pullTargets(zb, (c) => c.kind === 'zero_basis'),
          },
          missingProceeds: {
            count: mp.length,
            resolvableCount: mpResolvable,
            sample: mp.slice(0, SAMPLE),
            targets: pullTargets(mp, () => true),
          },
        });
        return;
      }
      // Opt-in Wallet column — only meaningful for per-wallet scope (US 8949);
      // per-person lines carry walletId=null. Resolve every owned wallet's label
      // so each disposal line can name its wallet.
      let buildOpts: { walletColumn?: { labels: Map<string, string> } } | undefined;
      if (q.walletColumn === '1' && formatter.scope === 'per-wallet') {
        const owned = await db
          .select({ id: wallets.id, label: wallets.label })
          .from(wallets)
          .where(eq(wallets.userId, userId));
        buildOpts = { walletColumn: { labels: new Map(owned.map((w) => [w.id, w.label])) } };
      }
      const { columns, rows } = formatter.build(disposals, buildOpts);
      const buf = Buffer.from(toCsv(columns, rows), 'utf8');
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${formatter.filename({ label, range })}"`);
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Chainbook-Caveats', String(caveats.length));
      res.setHeader('Content-Length', String(buf.length));
      res.end(buf);
      return;
    }

    const { events, caveats } = await extract(userId, { walletIds, from, to });

    if (q.caveats === '1') {
      res.json({ caveats });
      return;
    }

    const { columns, rows } = formatter.build(events);
    const buf = Buffer.from(toCsv(columns, rows), 'utf8');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${formatter.filename({ label, range })}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Chainbook-Caveats', String(caveats.length));
    res.setHeader('Content-Length', String(buf.length));
    res.end(buf);
  } catch (err) {
    console.error('Reports export error:', err);
    res.status(500).json({ error: 'Failed to generate export' });
  }
});

// A mint is base58 (32-44 chars). Validate the CHARSET, not just length, so a
// body-supplied mint can never carry path/query metacharacters into an outbound
// provider URL (DefiLlama / CoinGecko). Defense-in-depth: today the mint is
// re-joined to stored legs, but this keeps the boundary honest. (PRICE-002)
const base58Mint = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/, 'mint must be base58');

const resolveSchema = z.object({
  signature: z.string().min(64).max(96),
  mint: base58Mint,
});

router.post('/resolve-price', async (req: Request, res: Response) => {
  const userId = req.auth!.userId;
  const parsed = resolveSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Validation failed', details: parsed.error.errors });
    return;
  }
  try {
    const result = await resolveTransferPrices(userId, parsed.data);
    res.json(result);
  } catch (err) {
    console.error('Resolve price error:', err);
    res.status(500).json({ error: 'Failed to resolve price' });
  }
});

// Bulk price backfill: one DefiLlama sweep + grouped UPDATEs for a whole list
// of (signature, mint) targets, replacing the frontend's N per-item HTTP calls.
const resolveBulkSchema = z.object({
  targets: z
    .array(z.object({ signature: z.string().min(64).max(96), mint: base58Mint }))
    .max(50000),
});

router.post('/resolve-prices', heavyLimiter, async (req: Request, res: Response) => {
  const userId = req.auth!.userId;
  const parsed = resolveBulkSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Validation failed', details: parsed.error.errors });
    return;
  }
  try {
    // Serialise per user so concurrent bulk pulls don't each run the full
    // provider fan-out + UPDATE sweep and starve the event loop. (TAX-004)
    const result = await withUserLock(userId, () =>
      resolveTransferPricesBulk(userId, parsed.data.targets),
    );
    res.json(result);
  } catch (err) {
    console.error('Resolve prices (bulk) error:', err);
    res.status(500).json({ error: 'Failed to resolve prices' });
  }
});

export default router;
