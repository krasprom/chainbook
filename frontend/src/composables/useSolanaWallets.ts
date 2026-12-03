import { onScopeDispose, shallowRef } from 'vue';
import { getWallets } from '@wallet-standard/app';
import type { Wallet } from '@wallet-standard/base';
import { SolanaSignMessage } from '@solana/wallet-standard-features';

// A wallet is "usable for Chainbook login" iff it supports the Solana
// signMessage feature and advertises a solana:* chain. Wallets register
// themselves asynchronously after page load (some extensions inject late),
// so we listen for register/unregister events instead of snapshotting once.

function isSolanaWallet(w: Wallet): boolean {
  if (!(SolanaSignMessage in w.features)) return false;
  return w.chains.some((c) => c.startsWith('solana:'));
}

export function useSolanaWallets() {
  // shallowRef so Vue doesn't try to deep-proxy wallet objects — they
  // expose live methods (connect, signMessage) that break under reactivity.
  const wallets = shallowRef<readonly Wallet[]>([]);

  function refresh(): void {
    wallets.value = getWallets().get().filter(isSolanaWallet);
  }

  refresh();
  const offRegister = getWallets().on('register', refresh);
  const offUnregister = getWallets().on('unregister', refresh);

  onScopeDispose(() => {
    offRegister();
    offUnregister();
  });

  return { wallets };
}
