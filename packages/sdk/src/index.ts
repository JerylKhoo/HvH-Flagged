/**
 * Public entry point for `@flagged/sdk`. This is the module a cheat
 * script's `import { mem, act, human } from 'flagged'` resolves to in the
 * Worker sandbox (via an import map, §6.4) and the surface Monaco/the LLM
 * both see through `dist/flagged.d.ts`.
 */

export type {
  EntityRecord,
  BoneName,
  HonestView,
  SelfView,
  MemApi,
  Humanizer,
  ActApi,
  SmoothConfig,
  HumanApi,
  CheatTickContext,
  CheatScript,
  MapGeometry,
  MatchStatus,
  ScoreState
} from './types.js';

export { createMemApi } from './mem.js';
export { createActApi, type ActDrafts, type RecoilDraft } from './act.js';
export { createHumanApi } from './human.js';
