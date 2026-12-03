/**
 * 0030 backfills the counterparty of vote-Withdraw legs stored before normalize
 * learned to read it from the instruction (it used to be ''). The dedup key
 * includes from/to, so without the backfill a re-ingest of the same tx would
 * insert a second, now-named leg next to the old one and double the amount.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import { setupTestDb } from './helpers/test-db.js';
import { getDb } from '../src/db/db.js';

const here = dirname(fileURLToPath(import.meta.url));
const MIGRATION = readFileSync(join(here, '..', 'src', 'db', 'drizzle', '0030_vote_withdraw_counterparty.sql'), 'utf-8');

const SOL = 'So11111111111111111111111111111111111111111';
const VOTE = '5afRnmkFn1pRU9oussqwk1RRBVyoDgUkL16Jz4qNf574';
const RECIPIENT = '2n5KTrz1b5MLkPATsosHJhc9JsRtnMxAEq1mWHZiHsZR';
const AUTHORITY = '7BWGRwD8mCJt5Gf62jhNxfvmWDgNVJQSkfwbNk1Uu7Gm';
const OTHER = 'HRvUxVzm3jeugkQ6rDiW9GypReF4miv3B8aWddQyH5fy';

const raw = (accounts: string[], data = '4HSo5Vtj78vSyKZ9') =>
  JSON.stringify({ instructions: [{ programId: 'Vote111111111111111111111111111111111111111', accounts, data, innerInstructions: [] }] });

async function rows() {
  const r = await getDb().execute(sql`select signature, type, from_address, to_address from transfers order by signature`);
  return (r as unknown as { rows: Array<Record<string, string>> }).rows;
}

describe('migration 0030 — vote Withdraw counterparty backfill', () => {
  beforeAll(async () => {
    await setupTestDb();
    const db = getDb();
    await db.execute(sql`insert into users (id, email) values ('00000000-0000-0000-0000-000000000001', 'm@test.local')`);
    await db.execute(sql`insert into wallets (id, user_id, address, label) values
      ('00000000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000001', ${RECIPIENT}, 'recipient'),
      ('00000000-0000-0000-0000-0000000000a2', '00000000-0000-0000-0000-000000000001', ${VOTE}, 'vote')`);
    const ins = (sig: string, wallet: string, type: string, dir: string, from: string, to: string, rawData: string) =>
      db.execute(sql`insert into transfers (user_id, wallet_id, signature, block_time, direction, from_address, to_address, mint, amount, amount_raw, type, raw_data)
        values ('00000000-0000-0000-0000-000000000001', ${wallet}, ${sig}, now(), ${dir}, ${from}, ${to}, ${SOL}, 3.6, '3600000000', ${type}, ${rawData}::jsonb)`);
    // recipient side, already re-tagged VOTE_WITHDRAW, empty sender
    await ins('a-in', '00000000-0000-0000-0000-0000000000a1', 'VOTE_WITHDRAW', 'in', '', RECIPIENT, raw([VOTE, RECIPIENT, AUTHORITY]));
    // vote-account side, stored as UNKNOWN with empty recipient
    await ins('b-out', '00000000-0000-0000-0000-0000000000a2', 'UNKNOWN', 'out', VOTE, '', raw([VOTE, RECIPIENT, AUTHORITY]));
    // vote-account outflow whose Vote instruction is not a Withdraw for this wallet: untouched
    await ins('c-other', '00000000-0000-0000-0000-0000000000a2', 'UNKNOWN', 'out', VOTE, '', raw([OTHER, RECIPIENT, AUTHORITY]));
    // already named: untouched
    await ins('d-named', '00000000-0000-0000-0000-0000000000a1', 'VOTE_WITHDRAW', 'in', VOTE, RECIPIENT, raw([VOTE, RECIPIENT, AUTHORITY]));
    for (const stmt of MIGRATION.split('--> statement-breakpoint')) await db.execute(sql.raw(stmt));
  });

  it('names the vote account on the recipient leg', async () => {
    expect((await rows()).find((r) => r['signature'] === 'a-in')).toMatchObject({ type: 'VOTE_WITHDRAW', from_address: VOTE, to_address: RECIPIENT });
  });

  it('names the recipient on the vote-account leg and re-tags it VOTE_WITHDRAW', async () => {
    expect((await rows()).find((r) => r['signature'] === 'b-out')).toMatchObject({ type: 'VOTE_WITHDRAW', from_address: VOTE, to_address: RECIPIENT });
  });

  it('leaves rows without a matching Withdraw, or already named, as they were', async () => {
    const all = await rows();
    expect(all.find((r) => r['signature'] === 'c-other')).toMatchObject({ type: 'UNKNOWN', to_address: '' });
    expect(all.find((r) => r['signature'] === 'd-named')).toMatchObject({ from_address: VOTE });
  });
});
