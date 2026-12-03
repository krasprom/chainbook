# Static images

Files in this folder are served as-is by Vite at `/images/<name>`.

For the brand logo: drop the file as `logo.svg` (preferred) or `logo.png`
(fallback). Recommended specs:

- **logo.svg** — vector, single colour or multi-colour, viewBox starting at
  `0 0`. The mark is rendered at 22 × 22 px in the header brand link and
  larger on the auth pages.
- **logo.png** — 96 × 96 px or 192 × 192 px square, transparent background.

When a file is present here it overrides the placeholder gradient mark in
`AppHeader.vue` / `LoginView.vue` / `RegisterView.vue` (wired via
`<img src="/images/logo.svg">`). If you change the filename, update the
`src` attribute in those three files (search for `logo-mark`).
