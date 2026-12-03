import type { Express } from 'express';
import { authMiddleware } from '../../middleware/auth.js';
import { apiLimiter } from '../../middleware/rate-limit.js';
import {
  markModuleEnabled, registerValidatorImportHook, registerWalletKindHandler, type WalletKindHandler,
} from '../../services/module-registry.js';
import { FEATURE } from './constants.js';
import { createValidator } from './create.js';
import { withValidatorLock } from './lock.js';
import { resetValidator } from './repo.js';
import routes from './routes.js';
import { validatorSync } from './validator-sync.js';

export function isValidatorModuleEnabled(): boolean {
  return process.env['VALIDATORS_ENABLED'] !== 'false';
}

const handler: WalletKindHandler = {
  sync: (userId, wallet) => validatorSync(userId, wallet.validatorId!),
  reset: (_userId, wallet) => withValidatorLock(wallet.validatorId!, () => resetValidator(wallet.validatorId!)),
};

export function registerValidatorModule(app: Express): void {
  if (!isValidatorModuleEnabled()) return;
  markModuleEnabled(FEATURE);
  registerWalletKindHandler('validator_vote', handler);
  registerWalletKindHandler('validator_identity', handler);
  registerValidatorImportHook(createValidator);
  app.use('/api/validators', apiLimiter, authMiddleware, routes);
}

export { startValidatorEpochTimer } from './timer.js';
