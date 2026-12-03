import rateLimit from 'express-rate-limit';

// Rate limiters. The app is single-process and internet-facing with open
// registration, so without these any client can credential-stuff /login,
// brute-force the admin password, or grow the in-memory challenge Map at will.
//
// Behind Caddy the real client IP arrives via X-Forwarded-For; the app sets
// `trust proxy` (see app.ts) so express-rate-limit keys on it rather than on
// Caddy's loopback address.

const json429 = { error: 'Too many requests, please try again later.' };

// Tests (vitest sets NODE_ENV=test) fire many requests through supertest and
// would trip the limiter; skip there. Real environments are never 'test'.
const skip = () => process.env['NODE_ENV'] === 'test';

// Auth endpoints: credential entry points. Tight per-IP bucket.
export const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  skip,
  message: json429,
});

// Admin login: single shared password — strictest bucket + slow window.
export const adminLoginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  skip,
  message: json429,
});

// Registration: each new account can attach wallets and burn paid Helius
// credits, so signup is the most expensive unauthenticated entry point. A
// tighter per-IP bucket than general auth (which also covers login) caps how
// fast one source can mint fresh accounts.
export const signupLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  skip,
  message: json429,
});

// Unauthenticated wallet-challenge: each call mints a nonce into an in-memory
// Map. Bound the rate so the Map can't be grown without limit.
export const challengeLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  skip,
  message: json429,
});

// Broad limiter for authenticated API routes — generous, just a ceiling
// against a single token hammering expensive endpoints (sync, dashboard,
// reports) in a tight loop.
export const apiLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 300,
  standardHeaders: true,
  legacyHeaders: false,
  skip,
  message: json429,
});

// Tight per-IP bucket for the genuinely expensive authenticated endpoints:
// full/normal resync (up to 5000 pages of paid Helius), price backfill, tax
// export (full-history FIFO), and bulk price resolution (up to 50k DefiLlama
// targets). The blanket apiLimiter (300/min) is far too loose for these — one
// token could burn the paid API budget and pin the single-process box.
export const heavyLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  skip,
  message: json429,
});
