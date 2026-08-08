import { fileURLToPath } from 'node:url';
import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';

/**
 * Vite dev/build config for `@flagged/client`. Port is driven by
 * `CLIENT_PORT` (see `.env.example`); backend URLs are read from
 * `VITE_GAME_SERVER_URL` / `VITE_API_URL` at runtime via `import.meta.env`.
 *
 * `envDir` points at the REPO ROOT, not this package. This monorepo keeps a
 * single `.env` at the root (one file, shared by the game server, the API and
 * this client) — without `envDir`, Vite would look only in `packages/client/`,
 * find nothing, and the app would fail at runtime with
 * "VITE_GAME_SERVER_URL is not configured" even though the root `.env` sets it.
 * Keep one root `.env` rather than a second copy here, which would silently
 * drift from the values the backends actually use.
 */
const repoRoot = fileURLToPath(new URL('../../', import.meta.url));

export default defineConfig(({ mode }) => {
  // Load the root .env so CLIENT_PORT works whether it comes from the shell
  // or from the file. `loadEnv(mode, dir, '')` — the empty prefix loads
  // non-VITE_ vars too; only VITE_-prefixed ones are exposed to client code.
  const env = { ...loadEnv(mode, repoRoot, ''), ...process.env };

  return {
    plugins: [react()],
    envDir: repoRoot,
    server: {
      port: Number(env.CLIENT_PORT ?? 5173)
    }
  };
});
