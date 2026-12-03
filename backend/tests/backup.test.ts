/**
 * Backup round-trip: register a user, populate settings (wallet, contact,
 * category, rule) + a transfer, GET /api/backup/export, gunzip, POST it
 * back to /api/backup/import, and verify that:
 *   1. Export contains only settings (no transfers / categoryAssignments).
 *   2. Import wipes stray settings and restores from the file.
 *   3. Transfers belonging to the old (wiped) wallet are gone — they're
 *      rebuilt via Sync, which is out of scope for this test.
 */
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';

const guardMock = vi.fn();
vi.mock('../src/services/wallet-import-guard.js', () => ({ checkWalletEligibility: (...a: unknown[]) => guardMock(...a) }));
import request from 'supertest';
import { gunzipSync, gzipSync } from 'zlib';
import { setupTestDb } from './helpers/test-db.js';
import { createApp } from '../src/app.js';
import { getDb } from '../src/db/db.js';
import { users, validators, validatorEpochs, wallets } from '../src/db/schema.js';
import { eq } from 'drizzle-orm';
import { collectBackup, restoreBackup } from '../src/services/backup.js';
import { _resetModuleRegistryForTests, markModuleEnabled } from '../src/services/module-registry.js';
import { grantEntitlement } from '../src/services/entitlements.js';
import {
  enableLabelEncryption,
  getLabelEncryption,
} from '../src/services/label-encryption.js';

beforeAll(async () => {
  process.env['JWT_SECRET'] = 'test-secret';
  await setupTestDb();
});

const VOTE_A = 'VoteAddr1111111111111111111111111111111111';
const IDENT_A = 'IdentAddr111111111111111111111111111111111';

beforeEach(() => {
  _resetModuleRegistryForTests();
  guardMock.mockReset();
  guardMock.mockResolvedValue({ ok: true });
});

/** Module on, user entitled, registry confirms the (vote, identity) pair — the only state in which a pair restores. */
async function entitleValidators(userId: string, pair: { vote: string; identity: string } = { vote: VOTE_A, identity: IDENT_A }): Promise<void> {
  markModuleEnabled('validators');
  await grantEntitlement(userId, 'validators', 'admin');
  guardMock.mockImplementation(async (address: string) =>
    address === pair.vote ? { ok: false, reason: 'validator', validator: pair } : { ok: true });
}

const app = createApp();

describe('backup: export → import round trip (settings-only)', () => {
  let token = '';
  let walletId = '';

  it('seeds a user with settings (wallet, contact, category, rule) + a transfer', async () => {
    const reg = await request(app)
      .post('/api/auth/register')
      .send({ email: 'backup@example.com', password: 'secret123', name: 'B' });
    expect(reg.status).toBe(201);
    token = reg.body.token;

    const w = await request(app)
      .post('/api/wallets')
      .set('Authorization', `Bearer ${token}`)
      .send({ address: 'BNSr4AFTFwzkZgvpZQvspCfb3h36iUhKbDMuyXDV8kFT', label: 'Main' });
    expect(w.status).toBe(201);
    walletId = w.body.id;

    const c = await request(app)
      .post('/api/contacts')
      .set('Authorization', `Bearer ${token}`)
      .send({ address: 'OtherWalletAddr1111111111111111111111111111', label: 'Bob' });
    expect(c.status).toBe(201);

    // Pick the auto-seeded Balance Sheet tree, create one category under it.
    const trees = await request(app)
      .get('/api/category-trees')
      .set('Authorization', `Bearer ${token}`);
    expect(trees.status).toBe(200);
    const treeId = trees.body[0].id;

    const cat = await request(app)
      .post('/api/categories')
      .set('Authorization', `Bearer ${token}`)
      .send({ treeId, name: 'Salary' });
    expect(cat.status).toBe(201);

    // A transfer + note + category-assignment — should be wiped on import
    // (we only round-trip settings).
    const t = await request(app)
      .post('/api/transfers')
      .set('Authorization', `Bearer ${token}`)
      .send({
        walletId,
        direction: 'in',
        amount: '500',
        amountRaw: '500000000',
        mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
        symbol: 'USDC',
        decimals: 6,
        type: 'TRANSFER',
        fromAddress: 'OtherWalletAddr1111111111111111111111111111',
        toAddress: 'BNSr4AFTFwzkZgvpZQvspCfb3h36iUhKbDMuyXDV8kFT',
        blockTime: new Date('2026-04-01T12:00:00Z').toISOString(),
      });
    expect(t.status).toBe(201);
    const upd = await request(app)
      .put(`/api/transfers/${t.body.id}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ categoryIds: [cat.body.id], note: 'October paycheck' });
    expect(upd.status).toBe(200);
  });

  let backupBytes: Buffer;
  let backupJson: {
    wallets: unknown[];
    contacts: unknown[];
    rules: unknown[];
    categoryTrees: unknown[];
    categories: unknown[];
    transfers?: unknown[];
    categoryAssignments?: unknown[];
  };

  it('exports a gzipped settings-only backup file', async () => {
    const res = await request(app)
      .get('/api/backup/export')
      .set('Authorization', `Bearer ${token}`)
      .buffer(true)
      .parse((response, callback) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () => callback(null, Buffer.concat(chunks)));
      });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('application/gzip');
    expect(res.headers['content-disposition']).toMatch(/chainbook-backup-/);

    backupBytes = res.body as Buffer;
    backupJson = JSON.parse(gunzipSync(backupBytes).toString('utf8'));

    expect(backupJson.wallets).toHaveLength(1);
    expect(backupJson.contacts).toHaveLength(1);
    expect(backupJson.categories.length).toBeGreaterThanOrEqual(1);
    // Settings-only: transfers / categoryAssignments must NOT be emitted.
    expect(backupJson.transfers).toBeUndefined();
    expect(backupJson.categoryAssignments).toBeUndefined();
  });

  it('wipes and restores settings on import; transfers are gone (rebuild via Sync)', async () => {
    // Stray contact + stray category — both should be wiped during import.
    const stray = await request(app)
      .post('/api/contacts')
      .set('Authorization', `Bearer ${token}`)
      .send({ address: 'StrayAddr111111111111111111111111111111111', label: 'GoneAfterImport' });
    expect(stray.status).toBe(201);

    const res = await request(app)
      .post('/api/backup/import')
      .set('Authorization', `Bearer ${token}`)
      .set('Content-Type', 'application/gzip')
      .send(backupBytes);
    expect(res.status).toBe(200);
    expect(res.body.summary).toMatchObject({
      wallets: 1,
      contacts: 1,
    });
    // Settings-only summary — transfers / categoryAssignments fields gone.
    expect(res.body.summary.transfers).toBeUndefined();
    expect(res.body.summary.categoryAssignments).toBeUndefined();

    // Stray contact must be gone, Bob restored.
    const contacts = await request(app)
      .get('/api/contacts')
      .set('Authorization', `Bearer ${token}`);
    expect(contacts.status).toBe(200);
    expect(contacts.body.data.map((c: { label: string }) => c.label)).toEqual(['Bob']);

    // Transfers were cascade-deleted with the old wallet. Backup doesn't
    // carry them — user re-syncs to rebuild.
    const transfers = await request(app)
      .get('/api/transfers')
      .set('Authorization', `Bearer ${token}`);
    expect(transfers.status).toBe(200);
    expect(transfers.body.data).toHaveLength(0);
  });

  it('accepts legacy v1 files containing transfers / categoryAssignments and ignores them', async () => {
    const legacy = {
      format: 'chainbook-backup',
      version: 1,
      exportedAt: new Date().toISOString(),
      user: { email: 'backup@example.com', name: 'B' },
      wallets: [
        {
          id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
          address: 'LegacyWalletAddr11111111111111111111111111',
          label: 'Legacy',
          color: '#525252',
          blockchain: 'solana',
          lastSyncedAt: null,
          createdAt: new Date().toISOString(),
        },
      ],
      contacts: [],
      rules: [],
      categoryTrees: [],
      categories: [],
      transfers: [
        // Garbage payload — must be ignored, not validated.
        { whatever: true, garbage: 42 },
      ],
      categoryAssignments: [{ also: 'ignored' }],
    };
    const bytes = gzipSync(Buffer.from(JSON.stringify(legacy), 'utf8'));
    const res = await request(app)
      .post('/api/backup/import')
      .set('Authorization', `Bearer ${token}`)
      .set('Content-Type', 'application/gzip')
      .send(bytes);
    expect(res.status).toBe(200);
    expect(res.body.summary.wallets).toBe(1);
  });

  it('rejects invalid gzip', async () => {
    const res = await request(app)
      .post('/api/backup/import')
      .set('Authorization', `Bearer ${token}`)
      .set('Content-Type', 'application/gzip')
      .send(Buffer.from('not actually gzipped'));
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/gzip/i);
  });

  it('rejects invalid JSON shape', async () => {
    const bogus = gzipSync(Buffer.from(JSON.stringify({ format: 'wrong', version: 99 })));
    const res = await request(app)
      .post('/api/backup/import')
      .set('Authorization', `Bearer ${token}`)
      .set('Content-Type', 'application/gzip')
      .send(bogus);
    expect(res.status).toBe(400);
  });

  it('round-trips a validator and its two wallets (epochs are not restored)', async () => {
    const db = getDb();
    const [u] = await db.insert(users).values({ email: `val${Math.random()}@e.com`, passwordHash: 'x' }).returning();
    const userId = u!.id;
    const [v] = await db.insert(validators).values({ userId, voteAddress: 'VoteAddr1111111111111111111111111111111111', identityAddress: 'IdentAddr111111111111111111111111111111111', label: 'Validator', color: 'teal' }).returning();
    await db.insert(wallets).values([
      { userId, address: 'VoteAddr1111111111111111111111111111111111', label: 'Validator', color: 'teal', kind: 'validator_vote', validatorId: v!.id },
      { userId, address: 'IdentAddr111111111111111111111111111111111', label: 'Validator', color: 'teal', kind: 'validator_identity', validatorId: v!.id },
      { userId, address: 'PlainAddr111111111111111111111111111111111', label: 'Main', color: 'slate' },
    ]);
    await db.insert(validatorEpochs).values({ validatorId: v!.id, epoch: 900, status: 'done', source: 'rpc' });

    const exported = await collectBackup(userId);
    expect(exported.version).toBe(4);
    expect(exported.validators).toHaveLength(1);
    await entitleValidators(userId);
    const summary = await restoreBackup(userId, JSON.parse(JSON.stringify(exported)) as typeof exported);
    expect(summary).toMatchObject({ wallets: 3, validators: 1, validatorsSkipped: 0, walletsSkipped: 0 });

    const vs = await db.select().from(validators).where(eq(validators.userId, userId));
    expect(vs).toHaveLength(1);
    expect(vs[0]!.id).not.toBe(v!.id);
    expect(vs[0]).toMatchObject({ voteAddress: 'VoteAddr1111111111111111111111111111111111', identityAddress: 'IdentAddr111111111111111111111111111111111', label: 'Validator', color: 'teal' });
    const ws = await db.select().from(wallets).where(eq(wallets.userId, userId));
    const byAddr = new Map(ws.map((w) => [w.address, w]));
    expect(byAddr.get('VoteAddr1111111111111111111111111111111111')).toMatchObject({ kind: 'validator_vote', validatorId: vs[0]!.id });
    expect(byAddr.get('IdentAddr111111111111111111111111111111111')).toMatchObject({ kind: 'validator_identity', validatorId: vs[0]!.id });
    expect(byAddr.get('PlainAddr111111111111111111111111111111111')).toMatchObject({ kind: 'wallet', validatorId: null });
    expect(await db.select().from(validatorEpochs)).toHaveLength(0);
  });

  it('drops a validator-kind wallet whose validator is missing from the file', async () => {
    const db = getDb();
    const [u] = await db.insert(users).values({ email: `orph${Math.random()}@e.com`, passwordHash: 'x' }).returning();
    const now = new Date().toISOString();
    const summary = await restoreBackup(u!.id, {
      format: 'chainbook-backup', version: 4, exportedAt: now, user: { email: 'x', name: 'x' },
      wallets: [
        { id: 'w1', address: 'OrphanVote111111111111111111111111111111111', label: 'X', color: 'slate', blockchain: 'solana', lastSyncedAt: null, createdAt: now, kind: 'validator_vote', validatorId: 'gone' },
        { id: 'w2', address: 'PlainAddr111111111111111111111111111111111', label: 'Main', color: 'slate', blockchain: 'solana', lastSyncedAt: null, createdAt: now },
      ],
      contacts: [], rules: [], categoryTrees: [], categories: [], labelEncryption: undefined,
    });
    const ws = await db.select().from(wallets).where(eq(wallets.userId, u!.id));
    expect(ws.map((w) => w.address)).toEqual(['PlainAddr111111111111111111111111111111111']);
    expect(summary.wallets).toBe(1);
  });

  it('drops an incomplete validator pair (validator + its lone wallet)', async () => {
    const db = getDb();
    const [u] = await db.insert(users).values({ email: `half${Math.random()}@e.com`, passwordHash: 'x' }).returning();
    const now = new Date().toISOString();
    const VOTE = 'HalfVote11111111111111111111111111111111111';
    await restoreBackup(u!.id, {
      format: 'chainbook-backup', version: 4, exportedAt: now, user: { email: 'x', name: 'x' },
      validators: [{ id: 'v1', voteAddress: VOTE, identityAddress: 'HalfIdent1111111111111111111111111111111111', label: 'H', color: 'slate', createdAt: now }],
      wallets: [{ id: 'w1', address: VOTE, label: 'H', color: 'slate', blockchain: 'solana', lastSyncedAt: null, createdAt: now, kind: 'validator_vote', validatorId: 'v1' }],
      contacts: [], rules: [], categoryTrees: [], categories: [], labelEncryption: undefined,
    });
    expect(await db.select().from(validators).where(eq(validators.userId, u!.id))).toHaveLength(0);
    expect(await db.select().from(wallets).where(eq(wallets.userId, u!.id))).toHaveLength(0);
  });

  function validatorFile(vote: string, identity: string) {
    const now = new Date().toISOString();
    return {
      format: 'chainbook-backup' as const, version: 4 as const, exportedAt: now, user: { email: 'x', name: 'x' },
      validators: [{ id: 'v1', voteAddress: vote, identityAddress: identity, label: 'V', color: 'slate', createdAt: now }],
      wallets: [
        { id: 'w1', address: vote, label: 'V', color: 'slate', blockchain: 'solana', lastSyncedAt: null, createdAt: now, kind: 'validator_vote' as const, validatorId: 'v1' },
        { id: 'w2', address: identity, label: 'V', color: 'slate', blockchain: 'solana', lastSyncedAt: null, createdAt: now, kind: 'validator_identity' as const, validatorId: 'v1' },
        { id: 'w3', address: 'PlainAddr111111111111111111111111111111111', label: 'Main', color: 'slate', blockchain: 'solana', lastSyncedAt: null, createdAt: now },
      ],
      contacts: [], rules: [], categoryTrees: [], categories: [], labelEncryption: undefined,
    };
  }

  it('restore skips validator pairs when the user has no validator entitlement (plain wallets still restore)', async () => {
    const db = getDb();
    const [u] = await db.insert(users).values({ email: `noent${Math.random()}@e.com`, passwordHash: 'x' }).returning();
    markModuleEnabled('validators');
    guardMock.mockImplementation(async (address: string) => (address === VOTE_A ? { ok: false, reason: 'validator', validator: { vote: VOTE_A, identity: IDENT_A } } : { ok: true }));
    const summary = await restoreBackup(u!.id, validatorFile(VOTE_A, IDENT_A));
    expect(summary).toMatchObject({ wallets: 1, validators: 0, validatorsSkipped: 1 });
    expect(await db.select().from(validators).where(eq(validators.userId, u!.id))).toHaveLength(0);
    expect((await db.select().from(wallets).where(eq(wallets.userId, u!.id))).map((w) => w.address)).toEqual(['PlainAddr111111111111111111111111111111111']);
    // Entitled, but the module is off: same outcome.
    _resetModuleRegistryForTests();
    await grantEntitlement(u!.id, 'validators', 'admin');
    expect(await restoreBackup(u!.id, validatorFile(VOTE_A, IDENT_A))).toMatchObject({ validators: 0, validatorsSkipped: 1 });
  });

  it('restore skips a validator pair the on-chain registry does not confirm (unknown vote, or identity mismatch)', async () => {
    const db = getDb();
    const [u] = await db.insert(users).values({ email: `chain${Math.random()}@e.com`, passwordHash: 'x' }).returning();
    await entitleValidators(u!.id, { vote: VOTE_A, identity: 'SomeoneElse1111111111111111111111111111111' });
    expect(await restoreBackup(u!.id, validatorFile(VOTE_A, IDENT_A))).toMatchObject({ wallets: 1, validators: 0, validatorsSkipped: 1 });
    expect(await db.select().from(validators).where(eq(validators.userId, u!.id))).toHaveLength(0);
    expect(guardMock).toHaveBeenCalledWith(VOTE_A);

    guardMock.mockResolvedValue({ ok: true });
    expect(await restoreBackup(u!.id, validatorFile(VOTE_A, IDENT_A))).toMatchObject({ wallets: 1, validators: 0, validatorsSkipped: 1 });
  });

  it('restore fails closed when the registry lookup is unavailable, leaving existing settings untouched', async () => {
    const db = getDb();
    const [u] = await db.insert(users).values({ email: `down${Math.random()}@e.com`, passwordHash: 'x' }).returning();
    await db.insert(wallets).values({ userId: u!.id, address: 'Keep1111111111111111111111111111111111111111', label: 'Keep', color: 'slate' });
    await entitleValidators(u!.id);
    guardMock.mockRejectedValue(new Error('rpc down'));
    await expect(restoreBackup(u!.id, validatorFile(VOTE_A, IDENT_A))).rejects.toThrow(/rpc down/);
    guardMock.mockResolvedValue({ ok: true });
    guardMock.mockRejectedValueOnce(new Error('rpc down'));
    await expect(restoreBackup(u!.id, plainFile(['A1111111111111111111111111111111111111111111']))).rejects.toThrow(/rpc down/);
    expect((await db.select().from(wallets).where(eq(wallets.userId, u!.id))).map((w) => w.address)).toEqual(['Keep1111111111111111111111111111111111111111']);
  });

  function plainFile(addresses: string[]) {
    const now = new Date().toISOString();
    return {
      format: 'chainbook-backup' as const, version: 4 as const, exportedAt: now, user: { email: 'x', name: 'x' },
      wallets: addresses.map((address, i) => ({ id: `w${i}`, address, label: `W${i}`, color: 'slate', blockchain: 'solana', lastSyncedAt: null, createdAt: now })),
      contacts: [], rules: [], categoryTrees: [], categories: [], labelEncryption: undefined,
    };
  }

  it('plain wallets the import guard rejects (validator account, high-frequency) are dropped and counted, never restored as plain', async () => {
    const db = getDb();
    const [u] = await db.insert(users).values({ email: `guard${Math.random()}@e.com`, passwordHash: 'x' }).returning();
    const [HFT, VAL, OK] = ['Hft11111111111111111111111111111111111111111', VOTE_A, 'Ok111111111111111111111111111111111111111111'];
    guardMock.mockImplementation(async (address: string) => {
      if (address === HFT) return { ok: false, reason: 'high_frequency', details: { txCount: 1000, spanSeconds: 60 } };
      if (address === VAL) return { ok: false, reason: 'validator', validator: { vote: VOTE_A, identity: IDENT_A } };
      return { ok: true };
    });
    const summary = await restoreBackup(u!.id, plainFile([HFT!, VAL!, OK!]));
    expect(summary).toMatchObject({ wallets: 1, walletsSkipped: 2, validators: 0, validatorsSkipped: 0 });
    expect((await db.select().from(wallets).where(eq(wallets.userId, u!.id))).map((w) => w.address)).toEqual([OK]);
    expect(guardMock).toHaveBeenCalledTimes(3);
  });

  it('a file with more wallets than MAX_WALLETS_PER_USER is refused before the guard runs or anything is wiped', async () => {
    const db = getDb();
    const [u] = await db.insert(users).values({ email: `cap${Math.random()}@e.com`, passwordHash: 'x' }).returning();
    await db.insert(wallets).values({ userId: u!.id, address: 'Keep2222222222222222222222222222222222222222', label: 'Keep', color: 'slate' });
    process.env['MAX_WALLETS_PER_USER'] = '2';
    try {
      await expect(restoreBackup(u!.id, plainFile(['A1111111111111111111111111111111111111111111', 'B1111111111111111111111111111111111111111111', 'C1111111111111111111111111111111111111111111']))).rejects.toThrow(/more than 2 wallets/);
      expect(guardMock).not.toHaveBeenCalled();
      expect((await db.select().from(wallets).where(eq(wallets.userId, u!.id))).map((w) => w.address)).toEqual(['Keep2222222222222222222222222222222222222222']);

      const gz = gzipSync(Buffer.from(JSON.stringify(plainFile(['A1111111111111111111111111111111111111111111', 'B1111111111111111111111111111111111111111111', 'C1111111111111111111111111111111111111111111']))));
      const res = await request(app).post('/api/backup/import').set('Authorization', `Bearer ${token}`).set('Content-Type', 'application/gzip').send(gz);
      expect(res.status).toBe(422);
      expect(res.body).toEqual({ error: 'wallet_limit_reached', limit: 2 });
    } finally {
      delete process.env['MAX_WALLETS_PER_USER'];
    }
  });

  it('backup round-trips label-encryption keys (lossless restore)', async () => {
    const [u] = await getDb()
      .insert(users)
      .values({ email: `le${Math.random()}@e.com`, passwordHash: 'x' })
      .returning();
    const userId = u!.id;
    await enableLabelEncryption(userId, {
      wrappedPass: 'wp', wrappedRecovery: 'wr', saltPass: 'sp', saltRecovery: 'sr',
      kdfParams: { algo: 'argon2id', m: 19456, t: 2, p: 1 }, verifier: 'vf', labels: [],
    });
    const exported = await collectBackup(userId);
    expect(exported.labelEncryption).toMatchObject({ enabled: true, wrappedPass: 'wp', verifier: 'vf' });

    const [fresh] = await getDb()
      .insert(users)
      .values({ email: `fr${Math.random()}@e.com`, passwordHash: 'x' })
      .returning();
    await restoreBackup(fresh!.id, exported);
    const state = await getLabelEncryption(fresh!.id);
    expect(state.enabled).toBe(true);
    expect(state.wrappedPass).toBe('wp');
  });
});
