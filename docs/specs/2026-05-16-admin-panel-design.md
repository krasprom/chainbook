# Admin Panel — Design Spec

Simple read-only admin panel behind a root password. Shows user accounts with their wallets, without exposing PII (email masked, no passwords, no names).

## Backend

### Environment

`ADMIN_PASSWORD` — required. If unset, all `/api/admin/*` routes respond 503.

### Auth

- `POST /api/admin/login` — body `{ password: string }`. Compares via `crypto.timingSafeEqual` against `ADMIN_PASSWORD`. Returns `{ token }` — a JWT with payload `{ role: 'admin' }`, TTL 1h.
- `adminAuthMiddleware` — verifies JWT, checks `role === 'admin'`. Separate from user `authMiddleware`.

### Data endpoint

`GET /api/admin/users` — returns all users with aggregated data:

```ts
interface AdminUser {
  id: string;
  maskedEmail: string;       // "jo***@g***.com"
  createdAt: string;
  providers: string[];       // ['email', 'google', 'wallet']
  wallets: {
    address: string;         // public on-chain, not PII
    label: string;
    color: string;
    lastSyncedAt: string | null;
    transferCount: number;
  }[];
}
```

Email masking on backend: first 2 chars of local part + `***` + `@` + first char of domain + `***` + `.` + TLD. Never sent unmasked.

Fields that never leave the backend: `passwordHash`, `name`, `country`, `timezone`, `avatarUrl`.

### File

Single file `routes/admin.ts` — login endpoint + adminAuthMiddleware + data endpoint.

## Frontend

### Routing

Two new routes under `/admin`, outside `AppLayout`:

- `/admin/login` — `meta: { public: true }`
- `/admin` — guarded by admin token presence

### Components

- `views/admin/AdminLoginView.vue` — password input + submit. Stores token in `localStorage['chainbook.admin.token']`.
- `views/admin/AdminUsersView.vue` — table of users. Each row expandable to show wallets. Uses existing design tokens from `main.css`.

### Guard

Router `beforeEach` checks `localStorage['chainbook.admin.token']` for admin routes (except `/admin/login`).

## Security

- `passwordHash`, `name` never leave backend
- Email masked server-side
- Solana addresses are public on-chain data
- Admin JWT: 1h TTL, no refresh
- `timingSafeEqual` for password comparison (prevents timing attacks)
