-- Translate Helius source-name strings stored in transfers.from_address /
-- transfers.to_address back to canonical on-chain program IDs. Pre-#172,
-- the normalize fallback used `tx.source` directly when Helius didn't
-- surface a real user account — producing rows with values like
-- "ASSOCIATED_TOKEN_PROGRAM" or "SYSTEM_PROGRAM" that aren't valid
-- pubkeys and break explorer links.

-- Map for system-level program sources. Application-level sources
-- (JUPITER, TITAN, MAGIC_EDEN — aggregators with many program PDAs) are
-- left to the application layer to handle (frontend renders plain text
-- when the value isn't base58); we don't attempt to resolve them here.

UPDATE "transfers"
SET "from_address" = CASE "from_address"
  WHEN 'SYSTEM_PROGRAM'           THEN '11111111111111111111111111111111'
  WHEN 'TOKEN_PROGRAM'            THEN 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'
  WHEN 'TOKEN_2022_PROGRAM'       THEN 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'
  WHEN 'ASSOCIATED_TOKEN_PROGRAM' THEN 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL'
  WHEN 'STAKE_PROGRAM'            THEN 'Stake11111111111111111111111111111111111111'
  WHEN 'VOTE_PROGRAM'             THEN 'Vote111111111111111111111111111111111111111'
  WHEN 'COMPUTE_BUDGET'           THEN 'ComputeBudget111111111111111111111111111111'
  WHEN 'MEMO_PROGRAM'             THEN 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr'
  ELSE "from_address"
END
WHERE "from_address" IN (
  'SYSTEM_PROGRAM', 'TOKEN_PROGRAM', 'TOKEN_2022_PROGRAM',
  'ASSOCIATED_TOKEN_PROGRAM', 'STAKE_PROGRAM', 'VOTE_PROGRAM',
  'COMPUTE_BUDGET', 'MEMO_PROGRAM'
);

UPDATE "transfers"
SET "to_address" = CASE "to_address"
  WHEN 'SYSTEM_PROGRAM'           THEN '11111111111111111111111111111111'
  WHEN 'TOKEN_PROGRAM'            THEN 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'
  WHEN 'TOKEN_2022_PROGRAM'       THEN 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'
  WHEN 'ASSOCIATED_TOKEN_PROGRAM' THEN 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL'
  WHEN 'STAKE_PROGRAM'            THEN 'Stake11111111111111111111111111111111111111'
  WHEN 'VOTE_PROGRAM'             THEN 'Vote111111111111111111111111111111111111111'
  WHEN 'COMPUTE_BUDGET'           THEN 'ComputeBudget111111111111111111111111111111'
  WHEN 'MEMO_PROGRAM'             THEN 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr'
  ELSE "to_address"
END
WHERE "to_address" IN (
  'SYSTEM_PROGRAM', 'TOKEN_PROGRAM', 'TOKEN_2022_PROGRAM',
  'ASSOCIATED_TOKEN_PROGRAM', 'STAKE_PROGRAM', 'VOTE_PROGRAM',
  'COMPUTE_BUDGET', 'MEMO_PROGRAM'
);
