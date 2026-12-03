import type { Wallet } from '../db/schema.js';
import { hasEntitlement, listActiveEntitlements, type Feature } from './entitlements.js';

const enabledModules = new Set<Feature>();

export function markModuleEnabled(f: Feature): void {
  enabledModules.add(f);
}

export function isModuleEnabled(f: Feature): boolean {
  return enabledModules.has(f);
}

export function featureForKind(kind: string): Feature | null {
  return kind === 'validator_vote' || kind === 'validator_identity' ? 'validators' : null;
}

export async function userHasModule(userId: string, f: Feature): Promise<boolean> {
  return isModuleEnabled(f) && (await hasEntitlement(userId, f));
}

export async function featuresForUser(userId: string): Promise<Feature[]> {
  return (await listActiveEntitlements(userId)).filter((f) => enabledModules.has(f));
}

export interface WalletKindHandler {
  sync(userId: string, wallet: Wallet): Promise<{ inserted: number; total: number }>;
  /** Clear module state so the next sync rebuilds this wallet from scratch. */
  reset(userId: string, wallet: Wallet): Promise<void>;
}

const kindHandlers = new Map<string, WalletKindHandler>();

export function registerWalletKindHandler(kind: string, h: WalletKindHandler): void {
  kindHandlers.set(kind, h);
}

export function getWalletKindHandler(kind: string): WalletKindHandler | undefined {
  return kindHandlers.get(kind);
}

export interface ValidatorPair {
  vote: string;
  identity: string;
}

export type ValidatorImportHook = (args: {
  userId: string;
  label: string;
  color: string;
  validator: ValidatorPair;
}) => Promise<{ status: number; body: unknown }>;

let validatorImportHook: ValidatorImportHook | null = null;

export function registerValidatorImportHook(h: ValidatorImportHook): void {
  validatorImportHook = h;
}

export function getValidatorImportHook(): ValidatorImportHook | null {
  return validatorImportHook;
}

export function _resetModuleRegistryForTests(): void {
  enabledModules.clear();
  kindHandlers.clear();
  validatorImportHook = null;
}
