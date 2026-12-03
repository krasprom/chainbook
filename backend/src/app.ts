import express, { type Express } from 'express';
import 'express-async-errors';
import cors from 'cors';
import helmet from 'helmet';
import { ZodError } from 'zod';
import { authMiddleware } from './middleware/auth.js';
import { apiLimiter } from './middleware/rate-limit.js';
import { ParamError } from './lib/validation.js';
import authRoutes from './routes/auth.js';
import walletsRoutes from './routes/wallets.js';
import transfersRoutes from './routes/transfers.js';
import contactsRoutes from './routes/contacts.js';
import categoriesRoutes from './routes/categories.js';
import categoryTreesRoutes from './routes/category-trees.js';
import rulesRoutes from './routes/rules.js';
import syncRoutes from './routes/sync.js';
import blocklistRoutes from './routes/blocklist.js';
import backupRoutes from './routes/backup.js';
import dashboardRoutes from './routes/dashboard.js';
import reportsRoutes from './routes/reports.js';
import labelEncryptionRoutes from './routes/label-encryption.js';
import logsRoutes from './routes/logs.js';
import adminRoutes from './routes/admin.js';

/**
 * Build the Express app. Kept separate from index.ts so integration tests can
 * mount the same app under supertest without binding to a port.
 */
export interface CreateAppOptions {
  /** Optional feature modules (e.g. validators). Omitted in tests ⇒ core only. */
  modules?: Array<(app: Express) => void>;
}

export function createApp(opts: CreateAppOptions = {}): Express {
  const app = express();

  // Behind Caddy: trust the first proxy hop so req.ip / rate-limit keys use the
  // real client IP from X-Forwarded-For, not Caddy's loopback address.
  app.set('trust proxy', 1);

  // Security headers (X-Content-Type-Options, X-Frame-Options, HSTS, Referrer-
  // Policy, …). This is a JSON API, not an HTML origin, so helmet's CSP — meant
  // for HTML documents — is disabled here; the SPA's CSP belongs on Caddy where
  // the HTML is served. crossOriginResourcePolicy is relaxed so the separate
  // frontend origin can read API responses (CORS already gates that).
  app.use(
    helmet({
      contentSecurityPolicy: false,
      crossOriginResourcePolicy: { policy: 'cross-origin' },
    }),
  );

  app.use(
    cors({
      origin: process.env['FRONTEND_URL'] ?? 'http://localhost:5173',
      credentials: true,
    }),
  );
  app.use(express.json({ limit: '1mb' }));
  // Apple Sign-In posts back as application/x-www-form-urlencoded.
  app.use(express.urlencoded({ extended: false, limit: '1mb' }));

  app.get('/api/health', (_req, res) => {
    // Capabilities are static per server boot. Frontend probes this once on
    // mount to decide which optional features to expose (e.g. AI Explain
    // menu item is hidden when ANTHROPIC_API_KEY isn't configured).
    res.json({
      status: 'ok',
      timestamp: new Date().toISOString(),
      capabilities: {
        aiExplain: Boolean(process.env['ANTHROPIC_API_KEY']),
      },
    });
  });

  app.use('/api/auth', authRoutes);

  // apiLimiter (IP-keyed) runs BEFORE authMiddleware so an authenticated flood is
  // capped before it costs a per-request token_version DB lookup. (AUTH-003)
  app.use('/api/wallets', apiLimiter, authMiddleware, walletsRoutes);
  app.use('/api/transfers', apiLimiter, authMiddleware, transfersRoutes);
  app.use('/api/contacts', apiLimiter, authMiddleware, contactsRoutes);
  app.use('/api/categories', apiLimiter, authMiddleware, categoriesRoutes);
  app.use('/api/category-trees', apiLimiter, authMiddleware, categoryTreesRoutes);
  app.use('/api/rules', apiLimiter, authMiddleware, rulesRoutes);
  app.use('/api/sync', apiLimiter, authMiddleware, syncRoutes);
  app.use('/api/blocklist', apiLimiter, authMiddleware, blocklistRoutes);
  app.use('/api/backup', apiLimiter, authMiddleware, backupRoutes);
  app.use('/api/dashboard', apiLimiter, authMiddleware, dashboardRoutes);
  app.use('/api/reports', apiLimiter, authMiddleware, reportsRoutes);
  app.use('/api/label-encryption', apiLimiter, authMiddleware, labelEncryptionRoutes);
  app.use('/api/logs', apiLimiter, authMiddleware, logsRoutes);
  app.use('/api/admin', adminRoutes);

  for (const register of opts.modules ?? []) register(app);

  app.use((_req, res) => {
    res.status(404).json({ error: 'Not found' });
  });

  app.use(
    (
      err: Error,
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction,
    ) => {
      // Boundary-validation failures from async handlers (routed here by
      // express-async-errors) are client errors → 400, not 500.
      if (err instanceof ParamError) {
        res.status(400).json({ error: err.message });
        return;
      }
      if (err instanceof ZodError) {
        res.status(400).json({ error: 'Validation failed', details: err.errors });
        return;
      }
      // Body-parser errors (e.g. PayloadTooLargeError, malformed JSON) carry an
      // HTTP status; honor it rather than masking everything as 500.
      const status = (err as { status?: number; statusCode?: number }).status
        ?? (err as { statusCode?: number }).statusCode;
      if (typeof status === 'number' && status >= 400 && status < 500) {
        res.status(status).json({ error: err.message });
        return;
      }
      console.error('Unhandled error:', err);
      res.status(500).json({ error: 'Internal server error' });
    },
  );

  return app;
}
