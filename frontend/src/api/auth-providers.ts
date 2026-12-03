/**
 * Wrappers around the auth provider HTTP endpoints + Solana Wallet Standard
 * discovery / signMessage flow.
 */
import bs58 from 'bs58';
import type { Wallet, WalletAccount } from '@wallet-standard/base';
import {
  SolanaSignMessage,
  type SolanaSignMessageFeature,
} from '@solana/wallet-standard-features';
import { api } from './client';
import type { AuthResponse } from '@/types/api';

// ─── Google ─────────────────────────────────────────────────────────────────

export async function loginWithGoogle(idToken: string): Promise<AuthResponse> {
  return api.post<AuthResponse>('/api/auth/google', { idToken });
}

// AUTH-002: complete a link flow. Either confirm the existing account's password
// to attach the OAuth identity, or `separate: true` to make a fresh account.
export async function linkAccount(
  linkToken: string,
  opts: { password?: string; separate?: boolean },
): Promise<AuthResponse> {
  return api.post<AuthResponse>('/api/auth/link', { linkToken, ...opts });
}

// ─── Solana wallet ──────────────────────────────────────────────────────────

export interface SolanaWalletEntry {
  wallet: Wallet;
  account: WalletAccount;
  address: string;
}

/**
 * Trigger the Wallet Standard `standard:connect` feature on the given wallet
 * and return a Solana-capable entry. Throws if the wallet doesn't support
 * connect, the user cancels the popup, or no Solana account is returned.
 */
export async function connectSolanaWallet(wallet: Wallet): Promise<SolanaWalletEntry> {
  const isSolanaAccount = (a: WalletAccount): boolean =>
    a.chains.some((c) => c.startsWith('solana:'));

  let account = wallet.accounts.find(isSolanaAccount);
  if (!account) {
    const connect = (wallet.features as Record<string, unknown>)['standard:connect'] as
      | { connect: () => Promise<{ accounts: readonly WalletAccount[] }> }
      | undefined;
    if (!connect) {
      throw new Error(`${wallet.name} does not support standard:connect`);
    }
    const result = await connect.connect();
    account = result.accounts.find(isSolanaAccount) ?? result.accounts[0];
  }
  if (!account) throw new Error(`${wallet.name} did not return a Solana account`);
  return { wallet, account, address: account.address };
}

interface ChallengeResponse {
  nonce: string;
  message: string;
}

export async function loginWithSolanaWallet(
  entry: SolanaWalletEntry,
): Promise<AuthResponse> {
  const challenge = await api.post<ChallengeResponse>('/api/auth/wallet/challenge', {
    address: entry.address,
  });

  const feature = entry.wallet.features[SolanaSignMessage] as
    | SolanaSignMessageFeature[typeof SolanaSignMessage]
    | undefined;
  if (!feature) throw new Error('Wallet does not support signMessage');

  const messageBytes = new TextEncoder().encode(challenge.message);
  const [output] = await feature.signMessage({
    account: entry.account,
    message: messageBytes,
  });
  if (!output) throw new Error('Wallet returned no signature');

  return api.post<AuthResponse>('/api/auth/wallet/verify', {
    address: entry.address,
    signature: bs58.encode(output.signature),
  });
}
