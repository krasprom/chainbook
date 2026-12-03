/**
 * Backup endpoints — full snapshot export + replace-style import.
 *
 * Wire format is gzipped JSON. Export: `Content-Type: application/gzip`
 * + `Content-Disposition: attachment` so browsers save it as
 * `chainbook-backup-<date>.json.gz`. Import: client posts the same gzip
 * bytes raw; we decompress, validate, and restore inside one transaction.
 *
 * Replace-semantics: import wipes the user's existing data first. The
 * frontend confirms this with the user before sending. Identity rows are
 * never touched — the backup is bound to the logged-in account.
 */
import { Router, type Request, type Response } from 'express';
import express from 'express';
import { gzipSync, gunzipSync } from 'zlib';
import { z } from 'zod';
import {
  collectBackup,
  restoreBackup,
  backupV1Schema,
  BACKUP_VERSION,
  EligibilityCheckUnavailableError,
  RestoreLimitError,
} from '../services/backup.js';

const router = Router();

router.get('/export', async (req: Request, res: Response) => {
  try {
    const userId = req.auth!.userId;
    const payload = await collectBackup(userId);
    const json = JSON.stringify(payload);
    const compressed = gzipSync(Buffer.from(json, 'utf8'));
    const datestamp = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', 'application/gzip');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="chainbook-backup-${datestamp}.json.gz"`,
    );
    res.setHeader('Content-Length', String(compressed.length));
    res.setHeader('Cache-Control', 'no-store');
    res.end(compressed);
  } catch (err) {
    console.error('Backup export error:', err);
    res.status(500).json({ error: 'Failed to export backup' });
  }
});

// 8 MB compressed is plenty: a heavy account's JSON compresses ~10×, so this
// still covers ~80 MB raw. The old 100 MB limit + unbounded gunzipSync was a
// decompression-bomb vector (a few MB of crafted gzip inflates to many GB and
// OOMs the host). We also cap the DECOMPRESSED size below.
const importBodyParser = express.raw({ type: '*/*', limit: '8mb' });

// Hard ceiling on inflated output. gunzipSync throws ERR_BUFFER_TOO_LARGE once
// the output would exceed this, so a gzip bomb is rejected instead of allocating
// gigabytes on the single-process backend.
const MAX_DECOMPRESSED_BYTES = 64 * 1024 * 1024;

router.post('/import', importBodyParser, async (req: Request, res: Response) => {
  try {
    const userId = req.auth!.userId;
    if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
      res.status(400).json({ error: 'Empty request body' });
      return;
    }

    let json: string;
    try {
      json = gunzipSync(req.body, { maxOutputLength: MAX_DECOMPRESSED_BYTES }).toString('utf8');
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === 'ERR_BUFFER_TOO_LARGE') {
        res.status(413).json({ error: 'Backup too large' });
        return;
      }
      res.status(400).json({ error: 'Invalid gzip payload' });
      return;
    }

    let raw: unknown;
    try {
      raw = JSON.parse(json);
    } catch {
      res.status(400).json({ error: 'Invalid JSON' });
      return;
    }

    // Refuse explicitly newer formats so a future v2 file imported into an
    // older deploy fails loud, not silent-and-wrong.
    if (
      raw &&
      typeof raw === 'object' &&
      'version' in raw &&
      typeof (raw as { version: unknown }).version === 'number' &&
      (raw as { version: number }).version > BACKUP_VERSION
    ) {
      res.status(400).json({
        error: `Backup format version ${(raw as { version: number }).version} is newer than this server supports (v${BACKUP_VERSION}). Update Chainbook and try again.`,
      });
      return;
    }

    const parsed = backupV1Schema.safeParse(raw);
    if (!parsed.success) {
      res
        .status(400)
        .json({ error: 'Invalid backup file', details: parsed.error.errors });
      return;
    }

    const summary = await restoreBackup(userId, parsed.data);
    res.json({ ok: true, summary });
  } catch (err) {
    if (err instanceof z.ZodError) {
      res.status(400).json({ error: 'Validation failed', details: err.errors });
      return;
    }
    if (err instanceof RestoreLimitError) {
      res.status(422).json({ error: 'wallet_limit_reached', limit: err.limit });
      return;
    }
    if (err instanceof EligibilityCheckUnavailableError) {
      console.error('Backup import: eligibility check unavailable:', err);
      res.status(503).json({ error: 'wallet_check_unavailable' });
      return;
    }
    console.error('Backup import error:', err);
    res.status(500).json({ error: 'Failed to import backup' });
  }
});

export default router;
