/**
 * Entry point for `@flagged/api` (§4, §7.5): stateless HTTP API owning
 * persistence, Glicko-2 ranking, the async ladder, the leaderboard, replay
 * storage, and prompt-authored cheats (`llm.ts`, §6.4/§9, Task #10).
 *
 * Listens on `process.env.API_PORT` (see `.env.example`). Opens the
 * SQLite DB at `process.env.DATABASE_URL`.
 */

import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import express from 'express';
import type { Express } from 'express';
import { buildAuthRouter } from './auth/authRouter.js';
import { requireSessionSecret } from './auth/sessionToken.js';
import { openDatabase, type ApiDatabase } from './db.js';
import { HttpDetector, StubDetector, type Detector } from './detectorAdapter.js';
import { ensureBotGhost } from './ladder.js';
import { buildSubmissionsRouter } from './submissions.js';
import { buildLadderRouter } from './ladder.js';
import { buildLeaderboardRouter } from './leaderboard.js';
import { buildMatchesRouter } from './matches.js';
import { buildReplayStoreRouter } from './replayStore.js';
import { buildReviewsRouter } from './reviews.js';
import { buildLlmRouter } from './llm.js';
import { logger } from './logger.js';

/**
 * Pick the `Detector` implementation for the async ladder (§7.5): when
 * `DETECTOR_SERVICE_URL` is set, use the real detector over HTTP
 * (`HttpDetector`, wrapping `packages/server`'s ONNX-backed adjudication —
 * see `server/detector.ts`'s `OnnxDetector`/`createDetector`, which this
 * API process cannot import directly since `api` never imports `server`
 * code, ARCHITECTURE.md's import graph). Falls back to `StubDetector` when
 * unset, so the ladder stays fully runnable/testable with zero external
 * services (e.g. in CI, or before a detector service is stood up).
 */
function selectLadderDetector(env: NodeJS.ProcessEnv, detectorVersion: string): Detector {
  const serviceUrl = env.DETECTOR_SERVICE_URL;
  if (serviceUrl && serviceUrl.trim() !== '') {
    return new HttpDetector({ endpointUrl: serviceUrl, version: detectorVersion });
  }
  return new StubDetector({ version: detectorVersion });
}

export function createApp(options?: {
  readonly databaseUrl?: string;
  readonly detectorVersion?: string;
  /** Injectable for tests; when omitted, `buildAuthRouter` reads `process.env.SESSION_SECRET` and throws loudly if it's unset (Task #18 hard requirement — never a hardcoded fallback signing key). */
  readonly sessionSecret?: string;
}): { readonly app: Express; readonly db: ApiDatabase } {
  const databaseUrl = options?.databaseUrl ?? process.env.DATABASE_URL;
  const detectorVersion = options?.detectorVersion ?? process.env.DETECTOR_VERSION ?? 'v1';

  const db = openDatabase(databaseUrl);
  const detector = selectLadderDetector(process.env, detectorVersion);

  // Seed a couple of baseline bot ghosts so the ladder pool isn't empty on
  // a fresh DB (§7.5: "seeded bot ghosts to fill the pool early").
  ensureBotGhost(db, 'bot-ghost-passive', 'Ghost (Passive)');
  ensureBotGhost(db, 'bot-ghost-aggressive', 'Ghost (Aggressive)');

  const app = express();

  // CORS. The browser client is served from a different origin than this API
  // (5173 vs 3001, and different containers under Docker), so without these
  // headers every fetch from the client fails as a cross-origin block — which
  // surfaces to the user as "Could not reach the API server" even though the
  // API is healthy and reachable.
  //
  // `CORS_ALLOWED_ORIGINS` is a comma-separated allowlist; unset means "*",
  // which is fine for local dev and a hackathon demo but should be pinned to
  // real origins before this is ever exposed publicly.
  const allowedOrigins = (process.env.CORS_ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((o) => o.trim())
    .filter((o) => o.length > 0);

  app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (allowedOrigins.length === 0) {
      res.setHeader('Access-Control-Allow-Origin', '*');
    } else if (origin && allowedOrigins.includes(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
    }
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
    // `Authorization` is required here (not just `Content-Type`): auth-gated
    // routes like `GET /players/:playerId/matches` (Task #25's replay-viewer
    // match list) send a `Bearer` token, and any cross-origin GET/POST that
    // sets a custom header triggers a CORS preflight the browser will only
    // let through if that header is explicitly allow-listed. Without this,
    // every authenticated fetch from the client fails the preflight and
    // surfaces to the user as "Could not reach the API server" even though
    // the API is healthy — indistinguishable from a real outage.
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.setHeader('Access-Control-Max-Age', '86400');

    // Preflight: answer and stop, never fall through to a route.
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

  app.use(express.json({ limit: '2mb' }));

  /**
   * Body-parser error handler.
   *
   * Without this, a body `express.json()` cannot parse (malformed JSON, or a
   * value JSON.stringify emitted that JSON.parse rejects — notably `NaN`)
   * produces a bare HTML "400 Bad Request" and logs NOTHING. That is exactly
   * how finished matches were silently disappearing: the game server reported
   * a result, the API rejected it before any route or Zod schema ran, and
   * neither side could say why. Log the reason and answer in the API's own
   * envelope so a caller sees something actionable.
   */
  app.use((err: unknown, req: express.Request, res: express.Response, next: express.NextFunction) => {
    const isBodyParseError =
      err instanceof SyntaxError && 'body' in err && (err as { status?: number }).status === 400;
    if (!isBodyParseError) {
      next(err);
      return;
    }
    logger.error('rejected an unparseable request body', {
      path: req.path,
      reason: err.message
    });
    res.status(400).json({ success: false, error: 'Request body is not valid JSON.' });
  });

  app.get('/health', (_req, res) => {
    res.status(200).json({ success: true, data: { status: 'ok' } });
  });

  // Resolved once, here, so both the auth router and any other router that
  // needs to verify a bearer token (e.g. `buildMatchesRouter`'s own-history
  // route, Task #25) sign/verify against the exact same secret — passing
  // `options?.sessionSecret` through explicitly rather than letting each
  // router independently re-read `process.env.SESSION_SECRET` also keeps
  // `createApp({ sessionSecret })`'s test-injection story working for every
  // router, not just auth's.
  const sessionSecret = options?.sessionSecret ?? requireSessionSecret();

  app.use(buildAuthRouter({ db, sessionSecret }));
  app.use(buildSubmissionsRouter(db));
  app.use(buildLadderRouter(db, detector, detectorVersion));
  app.use(buildLeaderboardRouter(db, detectorVersion));
  app.use(buildMatchesRouter(db, sessionSecret));
  app.use(buildReplayStoreRouter(db));
  app.use(buildReviewsRouter(db, sessionSecret));
  app.use(buildLlmRouter());

  // 404 fallback — never leak framework internals.
  app.use((_req, res) => {
    res.status(404).json({ success: false, error: 'Not found.' });
  });

  return { app, db };
}

/**
 * True when this module was invoked directly (`node dist/index.js` /
 * `tsx src/index.ts`) rather than imported (e.g. by `createApp` tests).
 * Compares real (symlink-resolved) filesystem paths rather than raw URL
 * strings, since `process.argv[1]` and `import.meta.url` can disagree on
 * a symlinked path (e.g. macOS's `/tmp` -> `/private/tmp`) even when they
 * refer to the same file.
 */
function isMainModule(): boolean {
  const entryArg = process.argv[1];
  if (!entryArg) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(entryArg);
  } catch {
    return false;
  }
}

if (isMainModule()) {
  const port = Number(process.env.API_PORT ?? 3001);
  const { app } = createApp();
  app.listen(port, () => {
    logger.info(`@flagged/api listening`, { port });
  });
}
