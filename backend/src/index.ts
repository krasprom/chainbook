import dotenv from 'dotenv';
import { createApp } from './app.js';
import { seedKnownAddresses } from './services/known-addresses.js';
import { prewarmDefiSdks } from './services/defi-prewarm.js';
import { registerValidatorModule, isValidatorModuleEnabled, startValidatorEpochTimer } from './modules/validators/index.js';

dotenv.config();

// Last-resort guards. With express-async-errors + boundary validation a single
// bad request should already reach the Express error handler, but a stray
// rejection elsewhere must not terminate the single-process backend (Node's
// default on an unhandled rejection is to exit). Log and keep serving.
process.on('unhandledRejection', (reason) => {
  console.error('[unhandledRejection]', reason);
});
process.on('uncaughtException', (err) => {
  console.error('[uncaughtException]', err);
});

const app = createApp({ modules: [registerValidatorModule] });
const PORT = parseInt(process.env['PORT'] ?? '3000');

// Seed system-curated known addresses (idempotent). Don't block startup if it
// fails — the server is still usable, contacts and raw addresses still resolve.
seedKnownAddresses().catch((err) => {
  console.error('[seed:known_addresses] failed:', err);
});

// Fire-and-forget eager import of Kamino/Meteora/Jupiter SDK bundles so the
// first dashboard request doesn't pay the 5-10s cold-load cost.
prewarmDefiSdks();

if (isValidatorModuleEnabled()) startValidatorEpochTimer();

const server = app.listen(PORT, () => {
  console.log(`\n  🔗 Chainbook API running at http://localhost:${PORT}`);
  console.log(`  📋 Health check: http://localhost:${PORT}/api/health\n`);
});

// Slow-client / stuck-socket hardening: bound how long a client may take to send
// headers and the full request, and how long an idle keep-alive socket lingers,
// so a stalled or malicious peer can't hold a connection open indefinitely on the
// single-process box. requestTimeout stays generous for the ~5mb backup upload.
// (DASH-002) — headersTimeout must exceed keepAliveTimeout to avoid a race.
server.keepAliveTimeout = 15_000;
server.headersTimeout = 20_000;
server.requestTimeout = 60_000;

export default app;
