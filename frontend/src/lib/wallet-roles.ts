import type { Wallet } from '@/types/api';

export type WalletRole = 'vote' | 'identity';

/** The two validator wallets are separate entries everywhere; the role tells them apart when they share a label. */
export function walletRole(kind: string | null | undefined): WalletRole | null {
  if (kind === 'validator_vote') return 'vote';
  if (kind === 'validator_identity') return 'identity';
  return null;
}

/** Short chip text: `vote` / `ident`. */
export function walletRoleChip(kind: string | null | undefined): string | null {
  const role = walletRole(kind);
  return role === 'identity' ? 'ident' : role;
}

export function walletRoleTag(wallets: Wallet[], walletId: string): WalletRole | null {
  return walletRole(wallets.find((w) => w.id === walletId)?.kind);
}

export const VALIDATOR_FILTER_PREFIX = 'validator:';

export interface WalletOption {
  /** Wallet id, or `validator:<id>` for the virtual whole-validator entry. */
  key: string;
  label: string;
  color: string;
  address: string;
  walletIds: string[];
  /** Set on the virtual entry only. */
  validatorId: string | null;
  kind: string | null;
}

/** Dropdown entries: every wallet on its own, plus a virtual "vote + ident" entry ahead of each validator pair. */
export function walletOptions(wallets: Wallet[]): WalletOption[] {
  const out: WalletOption[] = [];
  const seen = new Set<string>();
  for (const w of wallets) {
    if (w.validatorId && !seen.has(w.validatorId)) {
      seen.add(w.validatorId);
      const pair = wallets.filter((x) => x.validatorId === w.validatorId);
      const vote = pair.find((x) => x.kind === 'validator_vote') ?? w;
      out.push({ key: `${VALIDATOR_FILTER_PREFIX}${w.validatorId}`, label: vote.label, color: vote.color, address: vote.address, walletIds: pair.map((x) => x.id), validatorId: w.validatorId, kind: null });
    }
    out.push({ key: w.id, label: w.label, color: w.color, address: w.address, walletIds: [w.id], validatorId: null, kind: w.kind ?? null });
  }
  return out;
}

/** Suffix for an option: role chip for a wallet, `vote + ident` for the virtual entry. */
export function optionSuffix(o: WalletOption): string | null {
  return o.validatorId ? 'vote + ident' : walletRoleChip(o.kind);
}

/** True when a persisted wallet filter still points at an existing wallet or validator. */
export function isKnownWalletFilter(wallets: Wallet[], value: string): boolean {
  return value !== '' && walletOptions(wallets).some((o) => o.key === value);
}

/** Maps the ledger wallet filter onto the API query param it belongs to. */
export function walletFilterQuery(value: string): { walletId?: string; validatorId?: string } {
  if (value.startsWith(VALIDATOR_FILTER_PREFIX)) return { validatorId: value.slice(VALIDATOR_FILTER_PREFIX.length) };
  return value ? { walletId: value } : {};
}
