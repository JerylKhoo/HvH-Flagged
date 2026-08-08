import { defineConfig } from 'vitest/config';

/**
 * Root Vitest config. Runs headless unit/integration tests for the
 * TypeScript workspaces (sim, sdk, server, api). `client` is excluded here —
 * it gets its own browser-oriented test setup when Wave 3 builds it.
 *
 * detector-train is Python and is not covered by this config.
 */
export default defineConfig({
  test: {
    environment: 'node',
    // `packages/server`'s integration tests boot a real Colyseus server
    // (native WS/uWebSockets internals) and connect real `colyseus.js`
    // WebSocket clients. Under vitest's default `pool: 'forks'`, some
    // object escaping via an unhandled rejection during that native
    // teardown fails to survive `process.send()` IPC serialization to the
    // parent ("first argument must be of type string or an instance of
    // Buffer..." from tinypool), crashing the whole run even though every
    // individual test passes. `pool: 'threads'` uses `postMessage`
    // structured-clone instead and does not hit this — verified fully
    // green (5/5) for `packages/server` under both `threads` (default
    // multi-thread) and `threads`+`singleThread`. sim/sdk/api tests are
    // pure synchronous logic with no native bindings, so this has no
    // behavioral effect on them.
    pool: 'threads',
    include: [
      'packages/sim/**/*.{test,spec}.ts',
      'packages/sdk/**/*.{test,spec}.ts',
      'packages/server/**/*.{test,spec}.ts',
      'packages/api/**/*.{test,spec}.ts',
      // `client` was excluded here with a note saying it would get its own
      // browser-oriented setup "when Wave 3 builds it". That never happened,
      // so every test under packages/client — including the reference-cheat
      // sandbox suite — silently never ran. A whole suite that exists but is
      // not executed is worse than no suite: it reads as coverage.
      //
      // The genuinely browser-dependent bits (real `Worker`, `blob:` module
      // URLs) are already handled inside those tests via fakes and `data:`
      // URL substitution, so they run headless under the node environment
      // like everything else.
      'packages/client/**/*.{test,spec}.{ts,tsx}'
    ],
    exclude: ['**/node_modules/**', '**/dist/**'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'html', 'lcov'],
      thresholds: {
        lines: 80,
        functions: 80,
        branches: 80,
        statements: 80
      }
    }
  }
});
