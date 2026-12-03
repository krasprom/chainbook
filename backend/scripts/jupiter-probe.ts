/**
 * Jupiter positions probe — uses the production adapter
 * (`adapters/jupiter`) to dump every kind of position for a wallet.
 * Useful for sanity-checking perp positions, open Limit Orders, and
 * active DCA accounts against a known account.
 *
 * Run from backend root:
 *
 *   cd backend && npx tsx scripts/jupiter-probe.ts <walletPubkey>
 *
 * Requires HELIUS_API_KEY in backend/.env.
 */
import { config as loadEnv } from 'dotenv';
import { resolve } from 'node:path';
import { createJupiterClient } from '../src/adapters/jupiter.js';

loadEnv({ path: resolve(process.cwd(), '.env') });

const HELIUS_KEY = process.env['HELIUS_API_KEY'];
if (!HELIUS_KEY) throw new Error('HELIUS_API_KEY env required (backend/.env)');

const wallet = process.argv[2] ?? '929uD14JKyFEtkkKMpYtW1FiMfXtXouG3itkfgcWCQD4';
const rpcUrl = `https://mainnet.helius-rpc.com/?api-key=${HELIUS_KEY}`;

console.log(`Probing wallet ${wallet}\n`);

const client = createJupiterClient({ rpcUrl });
const t0 = Date.now();
const positions = await client.getPositions(wallet);
const ms = Date.now() - t0;

const byKind = new Map<string, number>();
for (const p of positions) byKind.set(p.kind, (byKind.get(p.kind) ?? 0) + 1);

console.log(`Found ${positions.length} positions in ${ms}ms`);
console.log('By kind:', Object.fromEntries(byKind));
console.log('\nPositions:');
console.log(JSON.stringify(positions, null, 2));

const net = await client.getNetUsd(wallet);
console.log(`\nNet USD: ${net.toFixed(2)}`);

console.log('\nDONE');
