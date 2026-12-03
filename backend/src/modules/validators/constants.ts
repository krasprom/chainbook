export const FEATURE = 'validators' as const;
export const JITO_TIP_DISTRIBUTION_PROGRAM = '4R3gSG8BpU4t19KYj8CfnbtRpnT8gtk4dvTHxVRwc2r7';
export const VOTE_PROGRAM_ID = 'Vote111111111111111111111111111111111111111';
export const TRILLIUM_FIRST_EPOCH = 552;
export const TRILLIUM_BASE_URL = 'https://api.trillium.so';
// SVT validators history: per-epoch block rewards and vote fees from epoch 334 (323–333 are all zeros; Trillium has vote cost only from 904).
export const SVT_FIRST_EPOCH = 334;
export const SVT_BASE_URL = 'https://api.validators.svt.one';
export const INFLATION_FIRST_EPOCH = 150;
export const SLOTS_PER_EPOCH = 432_000;
export const VOTE_FEE_LAMPORTS_PER_SLOT = 5_000n;
export const RECONCILE_TOLERANCE_LAMPORTS = 10_000_000n;
// Identity residual within this share of a stats-sourced (SVT/Trillium) vote fee folds into the fee as source noise.
export const STATS_FEE_TOLERANCE_PCT = 5n;
export const ANCHOR_SLACK_LAMPORTS = 100_000n;
// One full-mode GTFA scan of an epoch: ~432k txs at 10 credits per 100.
export const FULL_EPOCH_SCAN_CREDITS = 43_200;
// Hard stop for one scan window: a full epoch of identity votes is 432 pages of 1000; 25% slack for transfers on top.
export const SCAN_MAX_PAGES = 540;
// A withdraw authority with a longer history is a busy wallet; its withdrawals are left to Find transactions.
export const WITHDRAWER_SIGNATURE_CAP = 5_000;
// Probe search (amendment 18): a leaf window is one GTFA page of identity votes; the budget caps one epoch per sync.
export const PROBE_LEAF_SLOTS = 256;
export const PROBE_BUDGET_CREDITS = 2_000;
export const PROBE_COST_CREDITS = 10;
export const LEAF_SCAN_COST_CREDITS = 100;

// A Jito claim is cranked in the epoch after its tip distribution, but late cranks happen (a 3.4 SOL claim of
// epoch 598 landed in 600 on the reference validator); a live sync that only re-checked k−1 would miss it forever.
export const MEV_CLAIM_LOOKBACK_EPOCHS = 3;

// Alpenglow (epoch 1064): no more vote transactions, so identity vote fees fall to ~0 and the vote account instead pays a
// flat Validator Admission Ticket at each epoch boundary. The ticket for epoch k+1 is debited inside window k.
export const ALPENGLOW_EPOCH = 1064;
export const ADMISSION_TICKET_LAMPORTS = 800_000_000n;
