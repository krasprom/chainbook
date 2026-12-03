import { createRouter, createWebHistory } from 'vue-router';
import { useAuthStore } from '@/stores/auth';

const router = createRouter({
  history: createWebHistory(),
  // Scroll to a #hash target when present (e.g. /faq#tax-exports). Views are
  // lazy-loaded, so the element may not be in the DOM the instant navigation
  // resolves — a short delay lets the async component mount before we scroll.
  scrollBehavior(to) {
    if (to.hash) {
      return new Promise((resolve) => {
        setTimeout(() => resolve({ el: to.hash, behavior: 'smooth', top: 12 }), 120);
      });
    }
    return { top: 0 };
  },
  routes: [
    {
      path: '/',
      name: 'home',
      component: () => import('@/views/LandingView.vue'),
      // Marketing landing — the primary crawl surface. Authenticated users
      // are bounced straight to the app in beforeEach.
      meta: { public: true },
    },
    {
      path: '/login',
      name: 'login',
      component: () => import('@/views/LoginView.vue'),
      meta: { public: true, title: 'Sign in' },
    },
    {
      path: '/register',
      name: 'register',
      component: () => import('@/views/RegisterView.vue'),
      meta: { public: true, title: 'Create account' },
    },
    {
      path: '/tools/export-solana-transactions-csv',
      name: 'tool-export-csv',
      component: () => import('@/views/tools/ExportCsvToolView.vue'),
      meta: {
        public: true,
        title: 'Export Solana transactions to CSV',
        description:
          'Export your Solana wallet transaction history to CSV — classified transfers, swaps collapsed, spam filtered, USD values at block time. Free and read-only.',
      },
    },
    {
      path: '/tools/solana-wallet-balance-on-date',
      name: 'tool-balance-on-date',
      component: () => import('@/views/tools/BalanceOnDateToolView.vue'),
      meta: {
        public: true,
        title: 'Solana wallet balance on any date',
        description:
          'Reconstruct what your Solana wallet held on any past date — per-token balances with historical USD values, exportable as CSV. Made for year-end statements and accountants.',
      },
    },
    {
      path: '/auth/oauth-return',
      name: 'oauth-return',
      component: () => import('@/views/OAuthReturnView.vue'),
      meta: { public: true },
    },
    {
      path: '/',
      component: () => import('@/components/layout/AppLayout.vue'),
      children: [
        {
          path: 'transfers',
          name: 'transfers',
          component: () => import('@/views/TransfersView.vue'),
          meta: { title: 'Transfers' },
        },
        {
          path: 'dashboard',
          name: 'dashboard',
          component: () => import('@/views/DashboardView.vue'),
          meta: { title: 'Dashboards' },
        },
        {
          path: 'reports',
          name: 'reports',
          component: () => import('@/views/ReportsView.vue'),
          meta: { title: 'Reports' },
        },
        {
          path: 'snapshots',
          name: 'snapshots',
          component: () => import('@/views/SnapshotView.vue'),
          meta: { title: 'Snapshots' },
        },
        {
          path: 'configuration',
          name: 'configuration',
          component: () => import('@/views/ConfigurationView.vue'),
          meta: { title: 'Settings' },
        },
        {
          path: 'faq',
          name: 'faq',
          component: () => import('@/views/FaqView.vue'),
          // SEO: FAQ is the one content-rich page — crawlable without login.
          meta: {
            public: true,
            title: 'FAQ & troubleshooting',
            description:
              'Answers on syncing Solana wallets, USD pricing, categories, spam filters, backups, DeFi positions and tax exports (US Form 8949, Germany, UK, Switzerland) in Chainbook.',
          },
        },
      ],
    },
    {
      path: '/admin/login',
      name: 'admin-login',
      component: () => import('@/views/admin/AdminLoginView.vue'),
      meta: { public: true },
    },
    {
      path: '/admin',
      name: 'admin',
      component: () => import('@/views/admin/AdminUsersView.vue'),
      meta: { public: true, admin: true },
    },
  ],
});

// Per-route <title>/description for crawlers that execute JS (Googlebot) and
// for shareability. The server-sent defaults in index.html stay canonical for
// non-JS fetchers until public routes are prerendered.
const DEFAULT_TITLE = 'Chainbook — personal accounting for Solana wallets';
const DEFAULT_DESCRIPTION =
  'Personal accounting for Solana wallets — one ledger across wallets, swaps collapsed, USD prices at block time, snapshots and tax-ready exports.';

router.afterEach((to) => {
  const title = typeof to.meta['title'] === 'string' ? to.meta['title'] : null;
  document.title = title ? `${title} — Chainbook` : DEFAULT_TITLE;
  const description =
    typeof to.meta['description'] === 'string' ? to.meta['description'] : DEFAULT_DESCRIPTION;
  document.querySelector('meta[name="description"]')?.setAttribute('content', description);
});

router.beforeEach((to) => {
  // Admin routes: guard by admin token, not user auth
  if (to.meta['admin']) {
    const adminToken = localStorage.getItem('chainbook.admin.token');
    if (!adminToken) return { name: 'admin-login' };
    return true;
  }

  const auth = useAuthStore();
  auth.hydrate();
  // Landing is for anonymous visitors; a signed-in user landing on "/" goes
  // straight to their ledger (preserves the pre-landing behavior).
  if (to.name === 'home' && auth.isAuthenticated) return { name: 'transfers' };
  if (to.meta['public']) return true;
  if (!auth.isAuthenticated) return { name: 'login', query: { next: to.fullPath } };
  return true;
});

export default router;
