import { describe, expect, it } from 'vitest';
import {
  describeLobbyJoinFailure,
  INITIAL_MATCHMAKING_STATE,
  isPlausibleRoomCode,
  matchmakingReducer,
  normalizeRoomCode,
  parseLobbyJoinError,
  type MatchmakingState
} from './lobbyLogic.js';

describe('normalizeRoomCode', () => {
  it('trims whitespace and uppercases', () => {
    expect(normalizeRoomCode('  abcd12 ')).toBe('ABCD12');
  });

  it('is idempotent on an already-normalized code', () => {
    expect(normalizeRoomCode('ABCD12')).toBe('ABCD12');
  });

  it('handles an empty/whitespace-only string', () => {
    expect(normalizeRoomCode('   ')).toBe('');
  });
});

describe('isPlausibleRoomCode', () => {
  it('accepts a 6-char in-alphabet code', () => {
    expect(isPlausibleRoomCode('23456789ABCDEFGHJKMNPQRSTUVWXYZ'.slice(0, 6))).toBe(true);
  });

  it('rejects the wrong length', () => {
    expect(isPlausibleRoomCode('ABCD')).toBe(false);
    expect(isPlausibleRoomCode('ABCDEFG')).toBe(false);
  });

  it('rejects ambiguous excluded characters (0, O, 1, I, L)', () => {
    expect(isPlausibleRoomCode('ABCD0O')).toBe(false);
    expect(isPlausibleRoomCode('ABCD1I')).toBe(false);
  });

  it('rejects an empty string', () => {
    expect(isPlausibleRoomCode('')).toBe(false);
  });
});

describe('parseLobbyJoinError', () => {
  it('parses CODE_NOT_FOUND', () => {
    const result = parseLobbyJoinError('[CODE_NOT_FOUND] No lobby found with that code. Double-check it with your friend.');
    expect(result.code).toBe('CODE_NOT_FOUND');
    expect(result.message).toMatch(/no lobby found/i);
  });

  it('parses LOBBY_FULL', () => {
    const result = parseLobbyJoinError('[LOBBY_FULL] That lobby is already full.');
    expect(result.code).toBe('LOBBY_FULL');
    expect(result.message).toMatch(/already full/i);
  });

  it('parses MATCH_ALREADY_STARTED', () => {
    const result = parseLobbyJoinError('[MATCH_ALREADY_STARTED] That match has already started.');
    expect(result.code).toBe('MATCH_ALREADY_STARTED');
    expect(result.message).toMatch(/already started/i);
  });

  it('falls back to UNKNOWN for an unparseable message (e.g. a network error)', () => {
    const result = parseLobbyJoinError('WebSocket connection failed');
    expect(result.code).toBe('UNKNOWN');
    expect(result.message).toBe('WebSocket connection failed');
  });

  it('falls back to a generic message for an empty string', () => {
    const result = parseLobbyJoinError('');
    expect(result.code).toBe('UNKNOWN');
    expect(result.message.length).toBeGreaterThan(0);
  });
});

describe('describeLobbyJoinFailure', () => {
  it('extracts the message from a real Error', () => {
    const result = describeLobbyJoinFailure(new Error('[LOBBY_FULL] That lobby is already full.'));
    expect(result.code).toBe('LOBBY_FULL');
  });

  it('stringifies a non-Error throw rather than crashing', () => {
    const result = describeLobbyJoinFailure('raw string throw');
    expect(result.code).toBe('UNKNOWN');
    expect(result.message).toBe('raw string throw');
  });

  it('never throws for null/undefined', () => {
    expect(() => describeLobbyJoinFailure(null)).not.toThrow();
    expect(() => describeLobbyJoinFailure(undefined)).not.toThrow();
  });
});

describe('matchmakingReducer — queued -> matched -> consume -> leave state machine', () => {
  it('starts idle', () => {
    expect(INITIAL_MATCHMAKING_STATE).toEqual({ kind: 'idle' });
  });

  it('START transitions to connecting from any state', () => {
    expect(matchmakingReducer(INITIAL_MATCHMAKING_STATE, { type: 'START' })).toEqual({ kind: 'connecting' });
    expect(matchmakingReducer({ kind: 'cancelled' }, { type: 'START' })).toEqual({ kind: 'connecting' });
  });

  it('QUEUED transitions connecting -> queued', () => {
    const next = matchmakingReducer({ kind: 'connecting' }, { type: 'QUEUED' });
    expect(next).toEqual({ kind: 'queued' });
  });

  it('QUEUED is ignored (stale event) if not currently connecting', () => {
    const state: MatchmakingState = { kind: 'cancelled' };
    expect(matchmakingReducer(state, { type: 'QUEUED' })).toBe(state);
  });

  it('MATCHED transitions queued -> matched', () => {
    expect(matchmakingReducer({ kind: 'queued' }, { type: 'MATCHED' })).toEqual({ kind: 'matched' });
  });

  it('MATCHED transitions connecting -> matched (opponent already waiting)', () => {
    expect(matchmakingReducer({ kind: 'connecting' }, { type: 'MATCHED' })).toEqual({ kind: 'matched' });
  });

  it('MATCHED is ignored if already cancelled/errored (stale event ordering)', () => {
    const cancelled: MatchmakingState = { kind: 'cancelled' };
    expect(matchmakingReducer(cancelled, { type: 'MATCHED' })).toBe(cancelled);
  });

  it('FAILED transitions to error with the given message from any state', () => {
    expect(matchmakingReducer({ kind: 'queued' }, { type: 'FAILED', message: 'boom' })).toEqual({
      kind: 'error',
      message: 'boom'
    });
  });

  it('CANCEL transitions queued -> cancelled', () => {
    expect(matchmakingReducer({ kind: 'queued' }, { type: 'CANCEL' })).toEqual({ kind: 'cancelled' });
  });

  it('CANCEL is a no-op once matched (cannot cancel a match already found)', () => {
    const matched: MatchmakingState = { kind: 'matched' };
    expect(matchmakingReducer(matched, { type: 'CANCEL' })).toBe(matched);
  });

  it('full happy path: idle -> connecting -> queued -> matched', () => {
    let state = INITIAL_MATCHMAKING_STATE;
    state = matchmakingReducer(state, { type: 'START' });
    expect(state.kind).toBe('connecting');
    state = matchmakingReducer(state, { type: 'QUEUED' });
    expect(state.kind).toBe('queued');
    state = matchmakingReducer(state, { type: 'MATCHED' });
    expect(state.kind).toBe('matched');
  });
});
