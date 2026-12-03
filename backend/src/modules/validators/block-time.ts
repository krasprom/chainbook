import type { ValidatorRpc } from './rpc.js';

// Long leader outages leave runs of 20+ skipped slots (epoch 412 starts 24 slots before its first block).
const BLOCK_TIME_SEARCH_SLOTS = 100;

/** Block time of `slot`, or of the first produced block shortly after it (skipped slots have none). */
export async function blockTimeNear(rpc: ValidatorRpc, slot: number): Promise<number> {
  for (let s = slot; s <= slot + BLOCK_TIME_SEARCH_SLOTS; s++) {
    const t = await rpc.getBlockTime(s);
    if (t != null) return t;
  }
  throw new Error(`no block time near slot ${slot}`);
}
