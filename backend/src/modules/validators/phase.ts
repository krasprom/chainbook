/**
 * What a running bundle sync is doing right now, for the Settings progress line. Process-local like the scan jobs in
 * routes.ts: one backend process serves the sync and the poll. Values: 'mev-backfill' | 'first-epoch' |
 * 'cross-reference' | 'withdrawals' | 'token-accounts' | 'epoch:<n>'; null when no sync runs.
 */
const phases = new Map<string, string>();

export function setSyncPhase(validatorId: string, phase: string | null): void {
  if (phase == null) phases.delete(validatorId);
  else phases.set(validatorId, phase);
}

export function getSyncPhase(validatorId: string): string | null {
  return phases.get(validatorId) ?? null;
}
