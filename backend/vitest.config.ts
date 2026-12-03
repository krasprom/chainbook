import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    setupFiles: ['./tests/setup.ts'],
    // All suites share one local Postgres; under full parallel fan-out a
    // DB-heavy test can starve past the 5s default and flake. Give it room.
    testTimeout: 20_000,
    // PGlite tests are CPU-bound; full-CPU fan-out starves some past the timeout.
    maxWorkers: 6,
  },
});
