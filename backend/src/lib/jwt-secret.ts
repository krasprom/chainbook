import dotenv from 'dotenv';

dotenv.config();

const FALLBACK = 'fallback-secret';
const MIN_PROD_LENGTH = 16;

// Resolve the HS256 signing secret once, at import time. In production a
// missing/placeholder/too-short secret is a silent full-auth-bypass risk
// (anyone can forge a token for any user, incl. admin), so fail fast at
// startup rather than booting with a forgeable key. Outside production we keep
// the dev fallback so local runs and tests work without an env file.
function resolveJwtSecret(): string {
  const secret = process.env['JWT_SECRET'];
  const isProd = process.env['NODE_ENV'] === 'production';

  if (isProd) {
    if (!secret || secret === FALLBACK || secret.length < MIN_PROD_LENGTH) {
      throw new Error(
        `JWT_SECRET must be set to a strong value (>= ${MIN_PROD_LENGTH} chars) in production. ` +
          'Refusing to start with a missing, placeholder, or weak secret.',
      );
    }
    return secret;
  }

  return secret ?? FALLBACK;
}

export const JWT_SECRET = resolveJwtSecret();
