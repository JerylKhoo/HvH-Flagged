/**
 * Shared HTTP response envelope + error helpers. Every route responds with
 * the same `{ success, data, error }` shape so client code has one
 * predictable contract. Error messages sent to callers are always
 * caller-safe strings — never a raw exception message or stack, which
 * could leak internals (hard rule).
 */

import type { Request, Response } from 'express';
import type { ZodError } from 'zod';
import { logger } from './logger.js';

export interface ApiSuccess<T> {
  readonly success: true;
  readonly data: T;
}

export interface ApiFailure {
  readonly success: false;
  readonly error: string;
}

export function sendSuccess<T>(res: Response, data: T, status = 200): void {
  const body: ApiSuccess<T> = { success: true, data };
  res.status(status).json(body);
}

export function sendFailure(res: Response, status: number, message: string): void {
  const body: ApiFailure = { success: false, error: message };
  res.status(status).json(body);
}

/**
 * Formats a Zod validation error into one caller-safe string.
 *
 * When a schema author wrote an explicit, user-facing message (e.g.
 * "Password must be at least 8 characters."), surface it — those messages
 * exist precisely so a user can fix their input. Falling back to a bare
 * `Invalid value for "password".` for those cases tells the user something
 * is wrong but not what, which is how a signup form becomes unusable.
 *
 * Zod supplies its own default text for issues with no custom message
 * (e.g. "String must contain at least 8 character(s)", or type errors that
 * echo the expected schema shape). Those can read as internal detail, so
 * anything without an author-written message still gets the generic form.
 */
export function formatValidationError(error: ZodError): string {
  const first = error.issues[0];
  if (!first) return 'Invalid request.';

  if (hasAuthoredMessage(first)) return first.message;

  const path = first.path.length > 0 ? first.path.join('.') : '(body)';
  return `Invalid value for "${path}".`;
}

/**
 * True when the issue carries a message the schema author wrote, rather than
 * one Zod generated. Zod marks generated messages by leaving them equal to
 * its own default text, so compare against the shapes Zod emits for the
 * issue kinds we use.
 */
function hasAuthoredMessage(issue: ZodError['issues'][number]): boolean {
  const message = issue.message;
  if (!message) return false;

  // Zod's generated defaults all begin with one of these. An authored
  // message is a full sentence aimed at a person ("Password must be at
  // least 8 characters."), so anything not matching a known Zod prefix is
  // treated as authored.
  const zodDefaultPrefixes = [
    'String must contain',
    'Number must be',
    'Array must contain',
    'Expected ',
    'Invalid enum value',
    'Invalid literal value',
    'Unrecognized key',
    'Invalid input',
    'Required'
  ];

  return !zodDefaultPrefixes.some((prefix) => message.startsWith(prefix));
}

/**
 * Wrap an async Express handler so a thrown/rejected error becomes a safe
 * 500 response instead of crashing the process or leaking a stack trace.
 * Route-specific handlers should still catch and translate expected error
 * cases (validation, not-found) themselves; this is the last-resort net.
 */
export function asyncRoute(
  handler: (req: Request, res: Response) => Promise<void>
): (req: Request, res: Response) => void {
  return (req, res) => {
    handler(req, res).catch((error: unknown) => {
      const detail = error instanceof Error ? error.message : 'unknown error';
      // Detailed context stays server-side (log), caller only gets a generic message.
      logger.error('unhandled route error', { detail, path: req.path });
      sendFailure(res, 500, 'Internal server error.');
    });
  };
}
