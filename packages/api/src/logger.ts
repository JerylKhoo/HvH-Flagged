/**
 * Minimal server-side logger. Keeps diagnostic output out of ad-hoc
 * `console.log` calls scattered through route handlers, and gives one
 * place to swap in a real structured logger later without touching call
 * sites. Never used to send data back to an HTTP caller — see
 * `httpErrors.ts` for the caller-safe response envelope.
 */

/* eslint-disable no-console -- this module IS the logging boundary. */

export const logger = {
  info(message: string, meta?: Record<string, unknown>): void {
    console.log(JSON.stringify({ level: 'info', message, ...meta }));
  },
  error(message: string, meta?: Record<string, unknown>): void {
    console.error(JSON.stringify({ level: 'error', message, ...meta }));
  }
};
