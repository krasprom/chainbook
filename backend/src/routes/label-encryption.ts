import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import {
  getLabelEncryption, enableLabelEncryption, disableLabelEncryption, updatePassphraseWrapper,
} from '../services/label-encryption.js';

const router = Router();

const labelEnc = z.object({ type: z.enum(['wallet', 'contact']), id: z.string().uuid(), enc: z.string().max(8192) });
const labelPlain = z.object({ type: z.enum(['wallet', 'contact']), id: z.string().uuid(), plaintext: z.string().max(2048) });

// Hard caps mirror backup.ts: ≤1000 wallets + ≤50000 contacts. One combined cap
// of 51000 bounds the array regardless of split.
const MAX_LABELS = 51_000;
const keyMaterial = {
  wrappedPass: z.string().max(8192),
  wrappedRecovery: z.string().max(8192),
  saltPass: z.string().max(512),
  saltRecovery: z.string().max(512),
  // Bound the stored KDF params so a client can't persist absurd values that
  // OOM its own future unlocks (the client also clamps defensively). (CRYPTO-002)
  kdfParams: z.object({
    algo: z.literal('argon2id'),
    m: z.number().int().min(8).max(262144),
    t: z.number().int().min(1).max(10),
    p: z.number().int().min(1).max(4),
  }),
  verifier: z.string().max(8192),
};
const enableSchema = z.object({ ...keyMaterial, labels: z.array(labelEnc).max(MAX_LABELS) });
const disableSchema = z.object({ labels: z.array(labelPlain).max(MAX_LABELS) });
const passphraseSchema = z.object({ wrappedPass: keyMaterial.wrappedPass, saltPass: keyMaterial.saltPass, kdfParams: keyMaterial.kdfParams, verifier: keyMaterial.verifier });

router.get('/', async (req: Request, res: Response) => {
  res.json(await getLabelEncryption(req.auth!.userId));
});

router.post('/enable', async (req: Request, res: Response) => {
  const parsed = enableSchema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: 'invalid_payload' }); return; }
  await enableLabelEncryption(req.auth!.userId, parsed.data);
  res.json({ ok: true });
});

router.post('/disable', async (req: Request, res: Response) => {
  const parsed = disableSchema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: 'invalid_payload' }); return; }
  await disableLabelEncryption(req.auth!.userId, parsed.data);
  res.json({ ok: true });
});

router.post('/passphrase', async (req: Request, res: Response) => {
  const parsed = passphraseSchema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: 'invalid_payload' }); return; }
  await updatePassphraseWrapper(req.auth!.userId, parsed.data);
  res.json({ ok: true });
});

export default router;
