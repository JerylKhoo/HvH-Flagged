import { defineConfig } from 'vitest/config';

/**
 * Client-local Vitest config (referenced by the root config's comment:
 * "client is excluded here — it gets its own browser-oriented test setup").
 *
 * Scope discipline: this config runs ONLY pure-logic tests that need no
 * real DOM/canvas/WebGL context — the interpolation math (`game/interpolate.ts`)
 * and the camera-interface seam (`game/cameras/*`, instantiated without a
 * real Babylon `Scene`/`Engine`). A pointer-lock FPS cannot be verified
 * headlessly (see the report for Task #4) — this config does not attempt to.
 */
export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.{test,spec}.ts'],
    exclude: ['**/node_modules/**', '**/dist/**']
  }
});
