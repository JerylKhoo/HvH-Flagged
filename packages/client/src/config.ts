/**
 * Backend URLs, resolved at RUNTIME from the address the page was served on.
 *
 * WHY NOT JUST `import.meta.env.VITE_API_URL`
 * -------------------------------------------
 * Vite inlines `VITE_*` variables at BUILD time — they become string literals
 * inside the bundle the browser downloads. A build with
 * `VITE_API_URL=http://localhost:3001` therefore ships JavaScript that calls
 * *the visitor's own machine*. On the host that works; for anyone else on the
 * network the page loads (they fetched it from the host's IP) and then every
 * API call fails, which surfaces as "cannot connect to API" on signup.
 *
 * Deriving the host from `window.location` instead means the app always talks
 * to whatever machine served it. `docker compose up` then works for LAN play
 * with no build arguments, no IP detection script, and nothing to update when
 * the network changes.
 *
 * The env vars still win when set, because they are the only way to point the
 * client at a backend on a DIFFERENT host from the frontend (a real
 * deployment, or a tunnel). This file is the single place either decision is
 * made — nothing else in the client reads `import.meta.env` for a URL.
 */

/** Protocol-aware WebSocket scheme: `wss:` when the page is HTTPS, else `ws:`. */
function websocketScheme(): string {
  return window.location.protocol === 'https:' ? 'wss:' : 'ws:';
}

function resolveApiUrl(): string {
  const configured = (import.meta.env.VITE_API_URL as string | undefined)?.trim();
  if (configured) return configured.replace(/\/+$/, '');
  // Same host the page came from, on the API's port. `hostname` (not `host`)
  // because `host` includes the frontend's port, which is the wrong one.
  return `${window.location.protocol}//${window.location.hostname}:3001`;
}

function resolveGameServerUrl(): string {
  const configured = (import.meta.env.VITE_GAME_SERVER_URL as string | undefined)?.trim();
  if (configured) return configured.replace(/\/+$/, '');
  return `${websocketScheme()}//${window.location.hostname}:2567`;
}

/**
 * Base URL of the HTTP API. Always a non-empty string: callers that used to
 * guard on "is this configured?" no longer need to, because a same-host
 * default always exists.
 */
export const API_URL: string = resolveApiUrl();

/** WebSocket URL of the Colyseus game server. */
export const GAME_SERVER_URL: string = resolveGameServerUrl();
