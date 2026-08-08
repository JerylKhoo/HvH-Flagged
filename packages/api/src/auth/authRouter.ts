/**
 * Auth HTTP routes (Task #18): signup, login, logout, "who am I". Scope is
 * deliberately minimal — username + password only, no email/reset flow/
 * profile fields (see FLAGGED_BUILD_SPEC.md's product scope note for this
 * task).
 *
 * Security posture (all hard requirements from the task spec):
 *  - bcrypt cost 12 for hashing (`users.ts`), never a fast hash.
 *  - Login returns the SAME generic error for "no such user" and "wrong
 *    password" (`GENERIC_LOGIN_ERROR` below), and `authenticate()` always
 *    performs a bcrypt compare (real or dummy hash) so the two cases are
 *    not distinguishable by response timing either.
 *  - Login is rate-limited per-IP AND per-username (`rateLimiter.ts`), so
 *    neither "spray across usernames from one IP" nor "hammer one
 *    username from many IPs" bypasses the limit alone.
 *  - Session tokens are HMAC-signed (`sessionToken.ts`) with
 *    `SESSION_SECRET`; `requireSessionSecret` is called at router-build
 *    time so a missing secret fails process startup loudly instead of
 *    silently issuing forgeable sessions.
 *  - Every response in this router is checked to exclude `passwordHash` —
 *    `UserRecord` (from `users.ts`) structurally has no such field, so
 *    there's nothing to accidentally leak via `sendSuccess(res, record)`.
 */

import { Router } from 'express';
import type { NextFunction, Request, Response } from 'express';
import type { ApiDatabase } from '../db.js';
import { asyncRoute, formatValidationError, sendFailure, sendSuccess } from '../httpErrors.js';
import { logger } from '../logger.js';
import { loginSchema, signupSchema } from '../schemas.js';
import { RateLimiter } from './rateLimiter.js';
import {
  issueSessionToken,
  requireSessionSecret,
  verifySessionToken,
  type SessionPayload
} from './sessionToken.js';
import { authenticate, createUser, UsernameTakenError } from './users.js';

/** Identical message for "unknown username" and "correct username, wrong password" — the whole point is that a caller cannot use this endpoint to tell the two apart (hard requirement). */
const GENERIC_LOGIN_ERROR = 'Invalid username or password.';

const LOGIN_RATE_LIMIT = { maxAttempts: 5, windowMs: 60_000 } as const; // 5 attempts/min per key

/** Best-effort caller IP: trust `x-forwarded-for`'s first hop if present (typical behind a single reverse proxy), else the socket address. Only used for rate-limit bucketing, never for authorization decisions. */
function callerIp(req: Request): string {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim().length > 0) {
    return forwarded.split(',')[0]?.trim() ?? 'unknown';
  }
  return req.socket.remoteAddress ?? 'unknown';
}

/** Augments Express's `Request` with the authenticated session, set by `requireAuth`. */
declare module 'express-serve-static-core' {
  interface Request {
    session?: SessionPayload;
  }
}

/**
 * Express middleware: requires a valid `Authorization: Bearer <token>`
 * header, verifies it against `SESSION_SECRET`, and attaches the decoded
 * payload to `req.session`. Rejects with 401 and a generic message on any
 * failure (missing header, malformed token, bad signature, expired) —
 * none of those cases should leak which specific thing was wrong, since
 * that's internal detail about the token format.
 */
export function requireAuth(secret: string) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const header = req.headers.authorization;
    if (!header || !header.startsWith('Bearer ')) {
      sendFailure(res, 401, 'Authentication required.');
      return;
    }
    const token = header.slice('Bearer '.length).trim();
    const result = verifySessionToken(secret, token);
    if (!result.ok) {
      sendFailure(res, 401, 'Session is invalid or has expired.');
      return;
    }
    req.session = result.payload;
    next();
  };
}

export interface BuildAuthRouterOptions {
  readonly db: ApiDatabase;
  /** Injectable for tests; defaults to reading `process.env.SESSION_SECRET` via `requireSessionSecret`. */
  readonly sessionSecret?: string;
  /** Injectable for tests that want a tighter/looser limit than the default. */
  readonly loginRateLimiter?: RateLimiter;
}

export function buildAuthRouter(options: BuildAuthRouterOptions): Router {
  const { db } = options;
  // Fails loudly (throws) at router-build time — i.e. at process startup
  // for the real app — if SESSION_SECRET is unset. See sessionToken.ts.
  const secret = options.sessionSecret ?? requireSessionSecret();
  const loginLimiter = options.loginRateLimiter ?? new RateLimiter(LOGIN_RATE_LIMIT);

  const router = Router();

  router.post(
    '/auth/signup',
    asyncRoute(async (req, res) => {
      const parsed = signupSchema.safeParse(req.body);
      if (!parsed.success) {
        sendFailure(res, 400, formatValidationError(parsed.error));
        return;
      }

      try {
        const user = await createUser(db, parsed.data.username, parsed.data.password);
        const token = issueSessionToken(secret, {
          userId: user.id,
          playerId: user.playerId,
          username: user.username
        });
        sendSuccess(res, { user, token }, 201);
      } catch (err) {
        if (err instanceof UsernameTakenError) {
          sendFailure(res, 409, 'That username is already taken.');
          return;
        }
        throw err;
      }
    })
  );

  router.post(
    '/auth/login',
    asyncRoute(async (req, res) => {
      const parsed = loginSchema.safeParse(req.body);
      if (!parsed.success) {
        // Even a shape-invalid body doesn't get a different message than a
        // real failed login, so malformed-vs-wrong-credentials isn't a
        // distinguishable signal either.
        sendFailure(res, 400, GENERIC_LOGIN_ERROR);
        return;
      }

      const ip = callerIp(req);
      const usernameKey = `username:${parsed.data.username.toLowerCase()}`;
      const ipKey = `ip:${ip}`;

      // Check BOTH axes before doing any bcrypt work — an attacker who is
      // already rate-limited shouldn't get to burn a bcrypt compare (or
      // learn timing from one) by hitting the endpoint anyway.
      const ipCheck = loginLimiter.consume(ipKey);
      const usernameCheck = loginLimiter.consume(usernameKey);
      if (!ipCheck.allowed || !usernameCheck.allowed) {
        const retryAfter = Math.max(ipCheck.retryAfterSeconds, usernameCheck.retryAfterSeconds);
        res.setHeader('Retry-After', String(retryAfter));
        logger.info('auth: login rate-limited', { ip, usernameAttempted: parsed.data.username });
        sendFailure(res, 429, 'Too many login attempts. Please try again shortly.');
        return;
      }

      const result = await authenticate(db, parsed.data.username, parsed.data.password);
      if (!result.ok || !result.user) {
        // Deliberately the SAME branch/message for "no such user" and
        // "wrong password" — see GENERIC_LOGIN_ERROR's doc comment.
        sendFailure(res, 401, GENERIC_LOGIN_ERROR);
        return;
      }

      const token = issueSessionToken(secret, {
        userId: result.user.id,
        playerId: result.user.playerId,
        username: result.user.username
      });
      sendSuccess(res, { user: result.user, token });
    })
  );

  // Stateless tokens: "logout" has no server-side session to destroy (no
  // session table, no revocation list — deliberately out of this minimal
  // scope). The endpoint exists so the client has one consistent contract
  // to call; it always succeeds and the client is responsible for
  // discarding its stored token. A truly revocable-session scheme would
  // need a server-side denylist/short TTL refresh flow — noted as a gap,
  // not silently implied to exist.
  router.post(
    '/auth/logout',
    asyncRoute(async (_req, res) => {
      sendSuccess(res, { loggedOut: true });
    })
  );

  router.get(
    '/auth/me',
    requireAuth(secret),
    asyncRoute(async (req, res) => {
      // requireAuth guarantees req.session is set before next() is called.
      const session = req.session as SessionPayload;
      sendSuccess(res, {
        userId: session.userId,
        playerId: session.playerId,
        username: session.username
      });
    })
  );

  return router;
}
