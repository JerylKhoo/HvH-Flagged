/**
 * Store/fetch player cheat scripts (§4, §7.5). Persists to the `cheats`
 * table. Every write goes through parameterized statements; every request
 * body is validated against `schemas.ts` before it touches the DB.
 */

import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import type { ApiDatabase } from './db.js';
import { asyncRoute, sendFailure, sendSuccess } from './httpErrors.js';
import { cheatIdParamSchema, playerIdParamSchema, submitCheatSchema } from './schemas.js';

export interface CheatRecord {
  readonly id: string;
  readonly playerId: string;
  readonly name: string;
  readonly source: string;
  readonly createdAt: string;
  readonly isActive: boolean;
}

interface CheatRow {
  id: string;
  player_id: string;
  name: string;
  source: string;
  created_at: string;
  is_active: number;
}

function rowToRecord(row: CheatRow): CheatRecord {
  return {
    id: row.id,
    playerId: row.player_id,
    name: row.name,
    source: row.source,
    createdAt: row.created_at,
    isActive: row.is_active === 1
  };
}

/** Insert a cheat submission, auto-registering the player row if it doesn't exist yet. */
export function submitCheat(db: ApiDatabase, playerId: string, name: string, source: string): CheatRecord {
  db.prepare('INSERT OR IGNORE INTO players (id, display_name, is_bot) VALUES (?, ?, 0)').run(
    playerId,
    playerId
  );

  const id = randomUUID();
  db.prepare('INSERT INTO cheats (id, player_id, name, source, is_active) VALUES (?, ?, ?, ?, 1)').run(
    id,
    playerId,
    name,
    source
  );

  const row = db
    .prepare<[string], CheatRow>('SELECT * FROM cheats WHERE id = ?')
    .get(id);
  if (!row) throw new Error('Failed to read back inserted cheat.');
  return rowToRecord(row);
}

export function getCheat(db: ApiDatabase, cheatId: string): CheatRecord | null {
  const row = db.prepare<[string], CheatRow>('SELECT * FROM cheats WHERE id = ?').get(cheatId);
  return row ? rowToRecord(row) : null;
}

export function listCheatsForPlayer(db: ApiDatabase, playerId: string): readonly CheatRecord[] {
  const rows = db
    .prepare<[string], CheatRow>('SELECT * FROM cheats WHERE player_id = ? ORDER BY created_at DESC')
    .all(playerId);
  return rows.map(rowToRecord);
}

/** Every active cheat, most-recently-submitted first, for ladder pool seeding. */
export function listActiveCheats(db: ApiDatabase): readonly CheatRecord[] {
  const rows = db
    .prepare<[], CheatRow>('SELECT * FROM cheats WHERE is_active = 1 ORDER BY created_at DESC')
    .all();
  return rows.map(rowToRecord);
}

export function buildSubmissionsRouter(db: ApiDatabase): Router {
  const router = Router();

  router.post(
    '/cheats',
    asyncRoute(async (req, res) => {
      const parsed = submitCheatSchema.safeParse(req.body);
      if (!parsed.success) {
        sendFailure(res, 400, 'Invalid cheat submission.');
        return;
      }
      const record = submitCheat(db, parsed.data.playerId, parsed.data.name, parsed.data.source);
      sendSuccess(res, record, 201);
    })
  );

  router.get(
    '/cheats/:cheatId',
    asyncRoute(async (req, res) => {
      const parsed = cheatIdParamSchema.safeParse(req.params);
      if (!parsed.success) {
        sendFailure(res, 400, 'Invalid cheat id.');
        return;
      }
      const record = getCheat(db, parsed.data.cheatId);
      if (!record) {
        sendFailure(res, 404, 'Cheat not found.');
        return;
      }
      sendSuccess(res, record);
    })
  );

  router.get(
    '/players/:playerId/cheats',
    asyncRoute(async (req, res) => {
      const parsed = playerIdParamSchema.safeParse(req.params);
      if (!parsed.success) {
        sendFailure(res, 400, 'Invalid player id.');
        return;
      }
      sendSuccess(res, listCheatsForPlayer(db, parsed.data.playerId));
    })
  );

  return router;
}
