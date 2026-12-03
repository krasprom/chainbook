export function isSyntheticSignature(sig: string): boolean {
  return sig.startsWith('epoch:');
}

export function syntheticEpoch(sig: string): number | null {
  const m = /^epoch:(\d+):/.exec(sig);
  return m ? Number(m[1]) : null;
}
