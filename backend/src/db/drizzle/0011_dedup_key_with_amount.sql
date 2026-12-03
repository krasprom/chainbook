-- Add amount_raw to the dedup_key uniqueness constraint.
--
-- Why: Helius emits multiple legs with identical (signature, mint,
-- direction, from, to) but different amounts in a single transaction —
-- typical Jupiter/DFLOW swap pattern where the user pays both rent
-- (~0.00204 SOL) and the swap principal (e.g. 3 SOL) to the same
-- destination ATA in two separate `nativeTransfers`. Without amount in
-- the unique key, the second insert silently no-ops on
-- ON CONFLICT DO NOTHING and the principal leg is lost — observed as
-- a 3 SOL drift on a real wallet (16.53 reconstructed vs 13.50 on-chain).
--
-- The new constraint is strictly stricter than the old one (adds a
-- column), so every row valid under the old key is valid under the new
-- one — no de-duplication step required before the swap.

ALTER TABLE transfers
  DROP CONSTRAINT IF EXISTS transfers_dedup_key;

ALTER TABLE transfers
  ADD CONSTRAINT transfers_dedup_key
  UNIQUE (signature, wallet_id, mint, direction, from_address, to_address, amount_raw);
