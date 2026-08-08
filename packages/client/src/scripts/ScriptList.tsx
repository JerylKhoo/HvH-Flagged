/**
 * Left pane of the Scripts section (§9/Task #19): the list of the current
 * user's saved scripts. Selecting one loads its source into
 * `ScriptEditor.tsx` on the right — see `ScriptsSection.tsx` for how the
 * two are wired together.
 */

import { useCallback, useEffect, useState } from 'react';
import { fetchSavedScripts, type SavedScript } from './scriptsApi.js';

export type ScriptListState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'error'; readonly message: string }
  | { readonly kind: 'ready'; readonly scripts: readonly SavedScript[] };

export interface ScriptListProps {
  readonly apiUrl: string | undefined;
  readonly playerId: string;
  readonly selectedScriptId: string | null;
  readonly onSelect: (script: SavedScript | null) => void;
  /** Bumped by the parent after a save, to trigger a refetch. */
  readonly refreshKey: number;
}

export function ScriptList({ apiUrl, playerId, selectedScriptId, onSelect, refreshKey }: ScriptListProps): JSX.Element {
  const [state, setState] = useState<ScriptListState>({ kind: 'loading' });

  const load = useCallback(async () => {
    if (!apiUrl) {
      setState({ kind: 'error', message: 'VITE_API_URL is not configured. Copy .env.example to .env and set it.' });
      return;
    }
    setState({ kind: 'loading' });
    const result = await fetchSavedScripts(apiUrl, playerId);
    if (!result.ok) {
      setState({ kind: 'error', message: result.message });
      return;
    }
    setState({ kind: 'ready', scripts: result.data });
  }, [apiUrl, playerId]);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  return (
    <div className="script-list">
      <div className="script-list-header">
        <h2>Your scripts</h2>
        <button type="button" className="script-list-refresh" onClick={() => void load()}>
          Refresh
        </button>
      </div>
      <button
        type="button"
        className={`script-list-item script-list-new${selectedScriptId === null ? ' script-list-item-selected' : ''}`}
        onClick={() => onSelect(null)}
      >
        + New script
      </button>
      {state.kind === 'loading' && <p className="script-list-status">Loading your scripts…</p>}
      {state.kind === 'error' && (
        <p className="script-list-status script-list-status-error" role="alert">
          {state.message}
        </p>
      )}
      {state.kind === 'ready' && state.scripts.length === 0 && (
        <p className="script-list-status">No saved scripts yet — write one and hit Save.</p>
      )}
      {state.kind === 'ready' && (
        <ul className="script-list-items">
          {state.scripts.map((script) => (
            <li key={script.id}>
              <button
                type="button"
                className={`script-list-item${selectedScriptId === script.id ? ' script-list-item-selected' : ''}`}
                onClick={() => onSelect(script)}
              >
                <span className="script-list-item-name">{script.name}</span>
                <span className="script-list-item-date">{new Date(script.createdAt).toLocaleString()}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
