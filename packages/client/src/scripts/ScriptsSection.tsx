/**
 * The Scripts section (§9/§19): a standalone area, separate from the game
 * view, where the user writes/saves/tests cheat scripts. Per the user's
 * explicit request ("the coding part of it shouldn't be in the game...
 * the user should be writing the code in its own section"), this is now
 * the ONLY place Monaco is mounted — `GameView.tsx` no longer embeds an
 * editor at all.
 *
 * Two tabs: "Editor" (list of saved scripts + the Monaco pane + the
 * prompt-authoring box) and "Guide" (`Tutorial.tsx` — the SDK walkthrough).
 * A freshly-loaded `WorkerHost` is forwarded up via `onWorkerReady` so the
 * app shell can hand it to `GameView` when a match starts — the sandbox
 * that was loaded here keeps running even after navigating back to the
 * lobby/game, since the shell (not this component) owns the `WorkerHost`
 * instance's lifetime.
 *
 * "Load into editor" (Task #29): the Guide tab's reference-cheat code
 * blocks can hand their source straight to the Editor tab. `Tutorial`
 * reports the chosen source up via `onLoadIntoEditor`; this component
 * wraps it in a synthetic, unsaved `SavedScript`-shaped object (a real
 * `id` isn't needed — `ScriptEditor` only uses `selectedScript.id` to
 * decide when to recreate its Monaco model, and `selectedScript.source`/
 * `.name` to seed it) and switches to the Editor tab. Nothing is persisted
 * server-side until the player clicks Save there themselves.
 */

import { useState } from 'react';
import { ScriptEditor } from './ScriptEditor.js';
import { ScriptList } from './ScriptList.js';
import { Tutorial } from './Tutorial.js';
import type { SavedScript } from './scriptsApi.js';
import type { WorkerHost } from '../sandbox/WorkerHost.js';

/** Builds an unsaved, editor-ready `SavedScript` from a reference-cheat's inlined source (see `referenceCheatSources.ts`). */
function toUnsavedScript(name: string, source: string): SavedScript {
  return {
    id: `reference-${name}`,
    playerId: '',
    name,
    source,
    createdAt: new Date().toISOString(),
    isActive: false
  };
}

const API_URL = import.meta.env.VITE_API_URL as string | undefined;

export type ScriptsTab = 'editor' | 'guide';

export interface ScriptsSectionProps {
  readonly playerId: string;
  /** Deterministic per-session seed for the cheat sandbox (§6.4) — same convention `main.tsx` already used for the match-scoped Editor. */
  readonly seed: number;
  readonly onWorkerReady?: (host: WorkerHost, scriptName: string) => void;
}

export function ScriptsSection({ playerId, seed, onWorkerReady }: ScriptsSectionProps): JSX.Element {
  const [tab, setTab] = useState<ScriptsTab>('editor');
  const [selectedScript, setSelectedScript] = useState<SavedScript | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);

  return (
    <div className="scripts-section">
      <div className="scripts-tabs" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'editor'}
          className={`scripts-tab${tab === 'editor' ? ' scripts-tab-active' : ''}`}
          onClick={() => setTab('editor')}
        >
          Editor
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'guide'}
          className={`scripts-tab${tab === 'guide' ? ' scripts-tab-active' : ''}`}
          onClick={() => setTab('guide')}
        >
          Guide
        </button>
      </div>

      {tab === 'editor' && (
        <div className="scripts-editor-layout">
          <ScriptList
            apiUrl={API_URL}
            playerId={playerId}
            selectedScriptId={selectedScript?.id ?? null}
            onSelect={setSelectedScript}
            refreshKey={refreshKey}
          />
          <ScriptEditor
            seed={seed}
            playerId={playerId}
            selectedScript={selectedScript}
            onWorkerReady={onWorkerReady}
            onSaved={(saved) => {
              setSelectedScript(saved);
              setRefreshKey((k) => k + 1);
            }}
          />
        </div>
      )}

      {tab === 'guide' && (
        <div className="scripts-guide-layout">
          <Tutorial
            onLoadIntoEditor={(name, source) => {
              setSelectedScript(toUnsavedScript(name, source));
              setTab('editor');
            }}
          />
        </div>
      )}
    </div>
  );
}
