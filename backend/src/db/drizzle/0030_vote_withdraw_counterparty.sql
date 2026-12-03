-- Vote-program Withdraw legs were stored with an empty counterparty: Helius
-- returns these txs as UNKNOWN without nativeTransfers, and the synthesized SOL
-- leg fell back to tx.source. normalize now reads the instruction accounts
-- [vote, recipient, authority]. Backfill old rows from raw_data so a re-ingest
-- dedups against them instead of inserting a second, named leg (the dedup key
-- includes from/to).

-- Recipient side (already re-tagged VOTE_WITHDRAW): sender = vote account.
WITH m AS (
  SELECT t."id", ix.vote
  FROM "transfers" t
  JOIN "wallets" w ON w."id" = t."wallet_id"
  CROSS JOIN LATERAL (
    SELECT e->'accounts'->>0 AS vote
    FROM jsonb_array_elements(t."raw_data"->'instructions') e
    WHERE e->>'programId' = 'Vote111111111111111111111111111111111111111'
      AND e->'accounts'->>1 = w."address"
      AND coalesce(e->'accounts'->>0, '') <> ''
    LIMIT 1
  ) ix
  WHERE t."type" = 'VOTE_WITHDRAW'
    AND t."direction" = 'in'
    AND t."from_address" = ''
    AND t."mint" = 'So11111111111111111111111111111111111111111'
    AND NOT EXISTS (
      SELECT 1 FROM "transfers" d
      WHERE d."signature" = t."signature" AND d."wallet_id" = t."wallet_id" AND d."mint" = t."mint"
        AND d."direction" = t."direction" AND d."from_address" = ix.vote
        AND d."to_address" = t."to_address" AND d."amount_raw" = t."amount_raw"
    )
)
UPDATE "transfers" SET "from_address" = m.vote FROM m WHERE "transfers"."id" = m."id";
--> statement-breakpoint

-- Vote-account side: only a Withdraw moves SOL out of a vote account.
WITH m AS (
  SELECT t."id", ix.recipient
  FROM "transfers" t
  JOIN "wallets" w ON w."id" = t."wallet_id"
  CROSS JOIN LATERAL (
    SELECT e->'accounts'->>1 AS recipient
    FROM jsonb_array_elements(t."raw_data"->'instructions') e
    WHERE e->>'programId' = 'Vote111111111111111111111111111111111111111'
      AND e->'accounts'->>0 = w."address"
      AND coalesce(e->'accounts'->>1, '') <> ''
    LIMIT 1
  ) ix
  WHERE t."direction" = 'out'
    AND t."to_address" = ''
    AND t."mint" = 'So11111111111111111111111111111111111111111'
    AND NOT EXISTS (
      SELECT 1 FROM "transfers" d
      WHERE d."signature" = t."signature" AND d."wallet_id" = t."wallet_id" AND d."mint" = t."mint"
        AND d."direction" = t."direction" AND d."from_address" = t."from_address"
        AND d."to_address" = ix.recipient AND d."amount_raw" = t."amount_raw"
    )
)
UPDATE "transfers" SET "to_address" = m.recipient, "type" = 'VOTE_WITHDRAW' FROM m WHERE "transfers"."id" = m."id";
