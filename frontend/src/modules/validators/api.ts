import { api } from '@/api/client';

export interface EpochRow {
  epoch: number;
  status: 'done' | 'partial' | 'retry' | 'error';
  source: 'rpc' | 'trillium' | 'svt' | 'mixed';
  inflationLamports: string | null;
  mevLamports: string | null;
  blockRewardLamports: string | null;
  voteCostLamports: string | null;
  voteResidualLamports: string | null;
  identityResidualLamports: string | null;
}

export interface ValidatorProgress {
  firstEpoch: number | null;
  lastClosed: number;
  total: number | null;
  terminal: number;
  lowestTerminal: number | null;
  highestTerminal: number | null;
  partial: number;
  pending: number;
  /** Running step of the bundle sync: 'mev-backfill' | 'first-epoch' | 'cross-reference' | 'withdrawals' | 'token-accounts' | 'epoch:<n>'; null when idle or queued. */
  phase: string | null;
}

export const fetchProgress = (validatorId: string) => api.get<ValidatorProgress>(`/api/validators/${validatorId}/progress`);
export const fetchEpochs = (validatorId: string) => api.get<EpochRow[]>(`/api/validators/${validatorId}/epochs`);
export const scanEstimate = (validatorId: string, epoch: number) =>
  api.get<{ credits: number }>(`/api/validators/${validatorId}/epochs/${epoch}/scan-estimate`);
export const startScan = (validatorId: string, epoch: number, wallet: 'vote' | 'identity') =>
  api.post<{ status: string }>(`/api/validators/${validatorId}/epochs/${epoch}/scan`, { wallet });
export const scanStatus = (validatorId: string, epoch: number, wallet: 'vote' | 'identity') =>
  api.get<{ status: 'idle' | 'running' | 'done' | 'error'; inserted?: number; error?: string }>(
    `/api/validators/${validatorId}/epochs/${epoch}/scan`,
    { query: { wallet } },
  );
