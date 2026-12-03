import { createApp } from 'vue';
import { createPinia } from 'pinia';
import App from './App.vue';
import router from './router';
import './styles/main.css';

// When a deploy lands while a user has the SPA open, dynamic-import chunks
// keep their old hashes in memory but no longer exist on disk — Caddy falls
// back to index.html, the browser tries to import HTML as a module and
// crashes with a MIME error. Vite fires `vite:preloadError` for exactly
// this case; the safe response is to hard-reload so the user gets the
// fresh index.html with the new chunk hashes.
window.addEventListener('vite:preloadError', (event) => {
  event.preventDefault();
  // Belt-and-braces against an infinite reload loop on a genuinely broken
  // build: only reload once per session.
  const KEY = 'chainbook.preloadReloaded';
  if (sessionStorage.getItem(KEY) === '1') return;
  sessionStorage.setItem(KEY, '1');
  window.location.reload();
});

// Same shape, but Vue Router's lazy-route loaders surface errors through
// the router itself rather than the window event in some cases.
router.onError((err) => {
  const msg = err instanceof Error ? err.message : String(err);
  if (/dynamically imported module|Failed to fetch dynamically/i.test(msg)) {
    const KEY = 'chainbook.preloadReloaded';
    if (sessionStorage.getItem(KEY) === '1') return;
    sessionStorage.setItem(KEY, '1');
    window.location.reload();
  }
});

const app = createApp(App);
app.use(createPinia());
app.use(router);
app.mount('#app');
