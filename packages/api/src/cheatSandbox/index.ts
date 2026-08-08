/**
 * Barrel for the headless Node cheat sandbox (Task #16) — the server-side
 * equivalent of `packages/client/src/sandbox/`. `ladder.ts` imports only
 * from here.
 */

export { createSandboxContext, createSeededRandomFn, type SandboxContext, type SdkBindingCell } from './context.js';
export { transpileCheatSource, type TranspileResult, type TranspileError } from './transpile.js';
export {
  loadCheatScript,
  runTickWithBudget,
  TICK_BUDGET_MS,
  type LoadedSandboxScript,
  type LoadResult,
  type LoadError,
  type TickRunResult
} from './runner.js';
export { CheatAgent, loadCheatAgent, type CheatAgentLoadResult, type CheatAgentLoadError } from './cheatAgent.js';
export { buildOrganicInput } from './organicBaseline.js';
