import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { sql, inArray, eq } from 'drizzle-orm';
import { getDb } from '../db/db.js';
import { users, authIdentities, wallets, transfers, syncStatus, ataSyncCursors, userEntitlements } from '../db/schema.js';
import { FEATURES, grantEntitlement, revokeEntitlement } from '../services/entitlements.js';
import { isUuid } from '../lib/validation.js';
import { JWT_SECRET } from '../lib/jwt-secret.js';
import { adminLoginLimiter } from '../middleware/rate-limit.js';
import { enqueueSync } from '../services/sync-queue.js';

const router = Router();

const ADMIN_PASSWORD = process.env['ADMIN_PASSWORD'];

// ─── guard: 503 if ADMIN_PASSWORD not configured ───────────────────────────

function ensureConfigured(_req: Request, res: Response, next: NextFunction): void {
  if (!ADMIN_PASSWORD) {
    res.status(503).json({ error: 'Admin panel not configured' });
    return;
  }
  next();
}

router.use(ensureConfigured);

// ─── POST /api/admin/login ─────────────────────────────────────────────────

const loginSchema = z.object({ password: z.string().min(1) });

router.post('/login', adminLoginLimiter, (req: Request, res: Response) => {
  const body = loginSchema.safeParse(req.body);
  if (!body.success) {
    res.status(400).json({ error: 'Password required' });
    return;
  }

  const given = Buffer.from(body.data.password, 'utf8');
  const expected = Buffer.from(ADMIN_PASSWORD!, 'utf8');

  // timingSafeEqual requires equal lengths — pad shorter buffer
  const maxLen = Math.max(given.length, expected.length);
  const a = Buffer.alloc(maxLen);
  const b = Buffer.alloc(maxLen);
  given.copy(a);
  expected.copy(b);

  if (!crypto.timingSafeEqual(a, b) || given.length !== expected.length) {
    res.status(401).json({ error: 'Invalid password' });
    return;
  }

  const token = jwt.sign({ role: 'admin' }, JWT_SECRET, { expiresIn: '1h' });
  res.json({ token });
});

// ─── admin auth middleware ──────────────────────────────────────────────────

function adminAuth(req: Request, res: Response, next: NextFunction): void {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Missing Authorization header' });
    return;
  }
  try {
    const payload = jwt.verify(header.slice(7), JWT_SECRET) as { role?: string };
    if (payload.role !== 'admin') throw new Error('not admin');
    next();
  } catch {
    res.status(401).json({ error: 'Invalid or expired admin token' });
  }
}

// ─── helpers ────────────────────────────────────────────────────────────────

function maskEmail(email: string): string {
  const at = email.indexOf('@');
  if (at < 0) return '***';
  const local = email.slice(0, at);
  const domain = email.slice(at + 1);
  const dot = domain.lastIndexOf('.');
  if (dot < 0) return `${local.slice(0, 2)}***@***`;
  const domainName = domain.slice(0, dot);
  const tld = domain.slice(dot);
  return `${local.slice(0, 2)}***@${domainName.slice(0, 1)}***${tld}`;
}

// ─── GET /api/admin/users ──────────────────────────────────────────────────

router.get('/users', adminAuth, async (_req: Request, res: Response) => {
  try {
    const db = getDb();

    // All users
    const allUsers = await db
      .select({ id: users.id, email: users.email, createdAt: users.createdAt })
      .from(users)
      .orderBy(users.createdAt);

    // Providers grouped by userId
    const allIdentities = await db
      .select({ userId: authIdentities.userId, provider: authIdentities.provider })
      .from(authIdentities);

    // Wallets with transfer counts
    const allWallets = await db
      .select({
        userId: wallets.userId,
        address: wallets.address,
        label: wallets.label,
        color: wallets.color,
        lastSyncedAt: wallets.lastSyncedAt,
        transferCount: sql<number>`(
          SELECT COUNT(*)::int FROM transfers
          WHERE transfers.wallet_id = ${wallets.id}
        )`,
      })
      .from(wallets)
      .orderBy(wallets.createdAt);

    const allEntitlements = await db
      .select({ userId: userEntitlements.userId, feature: userEntitlements.feature, expiresAt: userEntitlements.expiresAt })
      .from(userEntitlements);
    const now = Date.now();
    const featureMap = new Map<string, string[]>();
    for (const e of allEntitlements) {
      if (e.expiresAt && e.expiresAt.getTime() <= now) continue;
      featureMap.set(e.userId, [...(featureMap.get(e.userId) ?? []), e.feature]);
    }

    // Group
    const identityMap = new Map<string, string[]>();
    for (const row of allIdentities) {
      const arr = identityMap.get(row.userId) ?? [];
      if (!arr.includes(row.provider)) arr.push(row.provider);
      identityMap.set(row.userId, arr);
    }

    const walletMap = new Map<string, typeof allWallets>();
    for (const row of allWallets) {
      const arr = walletMap.get(row.userId) ?? [];
      arr.push(row);
      walletMap.set(row.userId, arr);
    }

    const result = allUsers.map((u) => ({
      id: u.id,
      maskedEmail: maskEmail(u.email),
      createdAt: u.createdAt,
      providers: identityMap.get(u.id) ?? [],
      features: featureMap.get(u.id) ?? [],
      wallets: (walletMap.get(u.id) ?? []).map((w) => ({
        address: w.address,
        label: w.label,
        color: w.color,
        lastSyncedAt: w.lastSyncedAt,
        transferCount: w.transferCount,
      })),
    }));

    res.json(result);
  } catch (err) {
    console.error('[admin] users fetch failed:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ─── APPROVE-drop additive rebuild ──────────────────────────────────────────
//
// The normalize fix (2ce61d4) recovers token legs that were dropped on
// APPROVE/REVOKE-mistyped txs, but only on a re-scan. These endpoints do an
// ADDITIVE rebuild: clear a wallet's sync cursors so the next sync re-scans
// from the top, then enqueue a deep sync. The sync INSERTs ON CONFLICT DO
// NOTHING, so existing rows (and the user's notes / categories) are untouched —
// only the previously-dropped legs get added. No transfers are deleted.
//
// A wallet is "affected" iff it has any APPROVE/REVOKE tx (only those could
// have had token legs dropped). Re-scanning an unaffected wallet is harmless,
// so this criterion is a cost optimizer, not a correctness gate.

async function findApproveAffectedWallets() {
  const db = getDb();
  return db
    .select({
      id: wallets.id,
      userId: wallets.userId,
      address: wallets.address,
      approveTxs: sql<number>`count(distinct ${transfers.signature})::int`,
    })
    .from(wallets)
    .innerJoin(transfers, eq(transfers.walletId, wallets.id))
    .where(inArray(transfers.txType, ['APPROVE', 'REVOKE']))
    .groupBy(wallets.id, wallets.userId, wallets.address)
    .orderBy(sql`count(distinct ${transfers.signature}) desc`);
}

// GET = dry run: preview the affected wallets, mutate nothing.
router.get('/rebuild-approve-dropped', adminAuth, async (_req: Request, res: Response) => {
  try {
    const affected = await findApproveAffectedWallets();
    res.json({
      affectedCount: affected.length,
      wallets: affected.map((w) => ({ address: w.address, approveTxs: w.approveTxs })),
    });
  } catch (err) {
    console.error('[admin] rebuild-approve dry-run failed:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

const applySchema = z.object({ maxPages: z.number().int().positive().max(50_000).optional() });

// POST = apply: clear cursors + enqueue a deep sync for each affected wallet.
router.post('/rebuild-approve-dropped', adminAuth, async (req: Request, res: Response) => {
  const body = applySchema.safeParse(req.body ?? {});
  if (!body.success) {
    res.status(400).json({ error: 'Invalid maxPages' });
    return;
  }
  const maxPages = body.data.maxPages ?? 5000;
  try {
    const db = getDb();
    const affected = await findApproveAffectedWallets();
    let enqueued = 0;
    for (const w of affected) {
      // Clear cursors so the next sync re-scans from the top of history. Do NOT
      // delete transfers — ON CONFLICT DO NOTHING adds only the dropped legs.
      await db.delete(syncStatus).where(eq(syncStatus.walletId, w.id));
      await db.delete(ataSyncCursors).where(eq(ataSyncCursors.walletId, w.id));
      enqueueSync({ userId: w.userId, walletId: w.id, maxPagesOverride: maxPages });
      enqueued++;
    }
    res.json({ enqueued, maxPages });
  } catch (err) {
    console.error('[admin] rebuild-approve apply failed:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ─── Entitlements (admin-granted module access) ──────────────────────────────

const featureSchema = z.object({ feature: z.enum(FEATURES) });

router.post('/users/:id/entitlements', adminAuth, async (req: Request, res: Response) => {
  const userId = req.params['id'] ?? '';
  if (!isUuid(userId)) {
    res.status(400).json({ error: 'Invalid id: expected a UUID' });
    return;
  }
  const parsed = featureSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Validation failed', details: parsed.error.errors });
    return;
  }
  await grantEntitlement(userId, parsed.data.feature, { source: 'admin', expiresAt: null });
  res.status(204).send();
});

router.delete('/users/:id/entitlements/:feature', adminAuth, async (req: Request, res: Response) => {
  const userId = req.params['id'] ?? '';
  const parsed = featureSchema.safeParse({ feature: req.params['feature'] });
  if (!isUuid(userId) || !parsed.success) {
    res.status(400).json({ error: 'Invalid user id or feature' });
    return;
  }
  await revokeEntitlement(userId, parsed.data.feature);
  res.status(204).send();
});

export default router;
