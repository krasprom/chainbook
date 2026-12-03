/**
 * One-off probe: dump every Kamino farms UserState for a wallet.
 *
 * Used to discover whether the wallet has positions in standalone farms
 * (KMNO staking, JLP boost, etc) vs farms tied to a vault/strategy.
 *
 *   cd backend && npx tsx scripts/kamino-farms-probe.ts <wallet>
 */
import { config as loadEnv } from 'dotenv';
import { resolve } from 'node:path';

loadEnv({ path: resolve(process.cwd(), '.env') });

const HELIUS_KEY = process.env['HELIUS_API_KEY'];
if (!HELIUS_KEY) throw new Error('HELIUS_API_KEY env required (backend/.env)');

const wallet = process.argv[2] ?? '929uD14JKyFEtkkKMpYtW1FiMfXtXouG3itkfgcWCQD4';
const rpcUrl = `https://mainnet.helius-rpc.com/?api-key=${HELIUS_KEY}`;

const kit = await import('@solana/kit');
const farms = await import('@kamino-finance/farms-sdk');
const Decimal = (await import('decimal.js')).default;

const rpc = kit.createSolanaRpc(rpcUrl) as unknown;
const FarmsCtor = farms.Farms as unknown as new (rpc: unknown) => InstanceType<typeof farms.Farms>;
const f = new FarmsCtor(rpc);

console.log(`Probing farms for ${wallet}`);
console.log(`Farms program: ${f.getProgramID()}\n`);

const ownerAddr = kit.address(wallet);

const userStates = await f.getAllUserStatesForUser(ownerAddr);
console.log(`Found ${userStates.length} farm user states`);

if (userStates.length === 0) {
  console.log('NO POSITIONS');
  process.exit(0);
}

// Pull each linked farm state to identify the staked-token mint.
const farmKeys = userStates.map((u) => u.userState.farmState);
type FarmAndKey = Awaited<ReturnType<typeof f.getAllFarmStatesByPubkeys>>[number];
const farmStates: FarmAndKey[] = await f.getAllFarmStatesByPubkeys(farmKeys);
const farmByKey = new Map(farmStates.map((fk) => [fk.key.toString(), fk]));

const now = new Decimal(Math.floor(Date.now() / 1000));
const userFarms = await f.getAllFarmsForUser(ownerAddr, now);

console.log(`getAllFarmsForUser returned ${userFarms.size} entries\n`);

for (const u of userStates) {
  const fk = farmByKey.get(u.userState.farmState.toString());
  const stakedMint = fk?.farmState.token.mint.toString() ?? '?';
  const stakedDecimals = fk ? Number(fk.farmState.token.decimals) : 0;
  // SDK already returns native units (lamportsToCollDecimal applied). Sum the
  // delegatee-keyed maps; do NOT divide by 10^decimals again.
  const userFarm = userFarms.get(u.userState.farmState);
  let activeNative: string | null = null;
  if (userFarm) {
    let total = new Decimal(0);
    for (const v of userFarm.activeStakeByDelegatee.values()) total = total.plus(v);
    for (const v of userFarm.pendingDepositStakeByDelegatee.values()) total = total.plus(v);
    activeNative = total.toString();
  }
  const vault = fk?.farmState.vaultId.toString();
  const strategy = fk?.farmState.strategyId.toString();
  const isStandalone = vault === '11111111111111111111111111111111' && strategy === '11111111111111111111111111111111';
  console.log(`---`);
  console.log(`farmState=${u.userState.farmState}`);
  console.log(`userState=${u.key}`);
  console.log(`stakedMint=${stakedMint} decimals=${stakedDecimals}`);
  console.log(`vaultId=${vault} strategyId=${strategy} → standalone=${isStandalone}`);
  console.log(`activeStakeNative=${activeNative ?? 'n/a'}`);
  if (userFarm) {
    console.log(`pendingRewards: ${userFarm.pendingRewards.length}`);
    for (const r of userFarm.pendingRewards) {
      console.log(`  rewardMint=${r.rewardTokenMint} cumulated=${r.cumulatedPendingRewards.toString()}`);
    }
  }
  if (fk) {
    console.log(`lockingMode=${fk.farmState.lockingMode.toString()} lockingDuration=${fk.farmState.lockingDuration.toString()}`);
  }
}

console.log('\nDONE');
