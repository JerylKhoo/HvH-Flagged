/**
 * Monaco cheat-code editor (§6.4, §9) — Task #19 UI rewrite.
 *
 * MOVED OUT OF THE GAME VIEW per the user's explicit request: "the coding
 * part of it shouldn't be in the game... the user should be writing the
 * code in its own section." This is that section's editor pane. It is the
 * same Monaco-plus-sandbox machinery the old `Editor.tsx` (now deleted)
 * used inside the match view, relocated here with two additions:
 *   - a "Save" action that persists the current script via `POST /cheats`
 *     (`scriptsApi.ts`'s `saveScript`) under the real `session.playerId`
 *     (Task #18) rather than an invented id;
 *   - loading an existing saved script's source when one is selected in
 *     `ScriptList.tsx`, via the `selectedScript` prop.
 *
 * SDK types are loaded via `addExtraLib` from `dist/flagged.d.ts` for
 * autocomplete + hover docs (§6.4) — no install, matching the spec's whole
 * point of shipping a `.d.ts`.
 *
 * Scope boundary unchanged from the old `Editor.tsx`: this component owns
 * editing + save + submit-into-sandbox. It does NOT own the match render
 * loop or the network send — `WorkerHost` is exposed via `onWorkerReady`
 * so whatever component is currently running a match (`GameView.tsx`) can
 * drive `runTick()` itself. The Worker stays loaded across a navigation
 * from Scripts back to a match precisely because this component is no
 * longer torn down when a match starts/ends — see the app shell for how
 * the `WorkerHost` instance is threaded through.
 *
 * `onWorkerReady` also forwards the loaded script's own `name` (from
 * `CheatScript.name`, reported back by `WorkerHost.load()`'s `ready`
 * outcome) alongside the host. `GameView.tsx` uses that name to decide
 * whether to draw the ESP overlay: ESP is a cheat (§9), not a feature —
 * gating it on "the loaded script is literally named 'wallhack'" is what
 * turns loading the wallhack reference script into the actual mechanism
 * that enables it, rather than "any script at all, even a pure aimbot,"
 * which is what the overlay used to key off of.
 */

import { useEffect, useRef, useState } from 'react';
import * as monaco from 'monaco-editor';
import { WorkerHost } from '../sandbox/WorkerHost.js';
import { saveScript, type SavedScript } from './scriptsApi.js';

const API_URL = import.meta.env.VITE_API_URL as string | undefined;

export type PromptStatus =
  | { readonly kind: 'idle' }
  | { readonly kind: 'loading' }
  | { readonly kind: 'error'; readonly message: string };

interface GenerateCheatResponse {
  readonly success: boolean;
  readonly data?: { readonly source: string; readonly provider: string };
  readonly error?: string;
}

/**
 * Call `POST /llm/generate-cheat` with a natural-language prompt (§9, §11:
 * "give each judge one sentence... LLM writes it"). Never throws for an
 * expected failure — every failure path resolves to `{ ok: false, message
 * }` so the caller can surface it inline without a try/catch at the call
 * site. This box lives in the Scripts section per the task brief ("the
 * prompt-authoring box... belongs here too").
 */
async function requestGeneratedCheat(
  apiUrl: string,
  prompt: string
): Promise<{ ok: true; source: string } | { ok: false; message: string }> {
  let response: Response;
  try {
    response = await fetch(`${apiUrl}/llm/generate-cheat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt })
    });
  } catch {
    return { ok: false, message: 'Could not reach the API server. Is it running?' };
  }

  let body: GenerateCheatResponse;
  try {
    body = (await response.json()) as GenerateCheatResponse;
  } catch {
    return { ok: false, message: 'API returned an unreadable response.' };
  }

  if (!response.ok || !body.success || !body.data) {
    return { ok: false, message: body.error ?? `Request failed (status ${response.status}).` };
  }

  return { ok: true, source: body.data.source };
}

/**
 * `dist/flagged.d.ts` as a raw string. Vite's `?raw` suffix imports a
 * file's contents as text at build time — no runtime fetch, no install,
 * matching §6.4's "load into Monaco via addExtraLib" requirement exactly.
 * Run `npm run build -w @flagged/sdk` before building/dev-serving the
 * client so this file exists (`packages/sdk/dist/flagged.d.ts`).
 */
// eslint-disable-next-line import/no-unresolved
import flaggedDts from '../../../sdk/dist/flagged.d.ts?raw';

export const DEFAULT_SCRIPT = `import { mem, act, human } from 'flagged';

export default {
  name: 'my-cheat',
  setup() {
    return {};
  },
  tick(view, me, state) {
    // view  = honest, LOS-gated info (what you'd legitimately see)
    // mem.* = reads that bypass the gate
    // act.* = writes that feed into YOUR input before it's sent
    // human.* = launder writes to look organic

    const enemy = view.visibleEnemies[0];
    if (!enemy) return;
  }
};
`;

export type EditorLoadStatus =
  | { readonly kind: 'idle' }
  | { readonly kind: 'loading' }
  | { readonly kind: 'ready'; readonly name: string }
  | { readonly kind: 'error'; readonly message: string };

export type SaveStatus =
  | { readonly kind: 'idle' }
  | { readonly kind: 'saving' }
  | { readonly kind: 'saved' }
  | { readonly kind: 'error'; readonly message: string };

export interface ScriptEditorProps {
  /** Match seed — passed through to the sandbox so `Math.random`/`human.*` laundering stays deterministic and replayable (§6.4/§7). Owned by whichever component knows the current/next match's room code; `0` is fine outside a match (the sandbox is still exercisable, just not tied to a specific replay). */
  readonly seed: number;
  /** The real player identity (Task #18) — required to save a script under this player, never invented/hardcoded. */
  readonly playerId: string;
  /** A saved script selected from `ScriptList.tsx`, or `null` for a fresh/default script. Changing identity (a different `id`) loads that script's source into the editor. */
  readonly selectedScript: SavedScript | null;
  /** Fired with a freshly-constructed, freshly-loaded `WorkerHost` every time a submit succeeds. */
  readonly onWorkerReady?: (host: WorkerHost, scriptName: string) => void;
  /** Fired on every load status transition. */
  readonly onStatusChange?: (status: EditorLoadStatus) => void;
  /** Fired after a successful save, so a parent (`ScriptsSection`) can refresh its script list. */
  readonly onSaved?: (saved: SavedScript) => void;
}

/** Register `flagged.d.ts` with Monaco's TypeScript language service once per Monaco instance (idempotent). */
function registerFlaggedTypes(): void {
  const languageDefaults = monaco.languages.typescript.typescriptDefaults;
  languageDefaults.addExtraLib(flaggedDts, 'file:///node_modules/@types/flagged/index.d.ts');
  languageDefaults.setCompilerOptions({
    ...languageDefaults.getCompilerOptions(),
    module: monaco.languages.typescript.ModuleKind.ESNext,
    target: monaco.languages.typescript.ScriptTarget.ES2020,
    moduleResolution: monaco.languages.typescript.ModuleResolutionKind.NodeJs,
    allowNonTsExtensions: true,
    strict: true
  });
}

export function ScriptEditor({
  seed,
  playerId,
  selectedScript,
  onWorkerReady,
  onStatusChange,
  onSaved
}: ScriptEditorProps): JSX.Element {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const editorInstanceRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  const workerHostRef = useRef<WorkerHost | null>(null);
  const [status, setStatusState] = useState<EditorLoadStatus>({ kind: 'idle' });
  const [prompt, setPrompt] = useState('');
  const [promptStatus, setPromptStatus] = useState<PromptStatus>({ kind: 'idle' });
  const [scriptName, setScriptName] = useState('my-cheat');
  const [saveStatus, setSaveStatus] = useState<SaveStatus>({ kind: 'idle' });

  const setStatus = (next: EditorLoadStatus): void => {
    setStatusState(next);
    onStatusChange?.(next);
  };

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    registerFlaggedTypes();

    const model = monaco.editor.createModel(
      selectedScript?.source ?? DEFAULT_SCRIPT,
      'typescript',
      monaco.Uri.parse(`file:///cheat-script-${Date.now()}.ts`)
    );

    const instance = monaco.editor.create(container, {
      model,
      theme: 'vs-dark',
      automaticLayout: true,
      minimap: { enabled: false },
      fontSize: 13
    });
    editorInstanceRef.current = instance;

    return () => {
      instance.dispose();
      model.dispose();
      editorInstanceRef.current = null;
    };
    // Re-create the editor's model when the selected script's identity
    // changes (a different saved script was picked from ScriptList), or on
    // mount for a fresh/default script — subsequent edits live entirely in
    // Monaco's own model until the next selection change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedScript?.id]);

  useEffect(() => {
    if (selectedScript) setScriptName(selectedScript.name);
  }, [selectedScript]);

  // NOTE: there is deliberately NO unmount cleanup that disposes the loaded
  // WorkerHost here.
  //
  // This component previously terminated the Worker on unmount. But the whole
  // point of loading a script is to use it in the GAME, and reaching the game
  // means navigating away from the Scripts screen — which unmounts this
  // component. So the Worker was killed at exactly the moment it became
  // useful, while `main.tsx` went on holding the dead handle and passing it to
  // `GameView`. Every `runTick()` against it then failed silently.
  //
  // The symptom was precise and misleading: the wallhack still "worked",
  // because its effect is the ESP overlay, which the renderer draws from the
  // `loadedScriptName` STRING — no Worker involved. Aimbot, triggerbot and
  // spinbot all need the live Worker to rewrite outgoing input, so all three
  // appeared broken while one appeared fine.
  //
  // Ownership now sits with `main.tsx`, which outlives every screen: it holds
  // the host, hands it to `GameView`, and disposes the previous one when a new
  // script is loaded (see `handleWorkerReady`). A resubmit still cannot leak
  // Workers — `handleRun` below disposes the outgoing host before creating its
  // replacement.

  async function handleRun(): Promise<void> {
    const editorInstance = editorInstanceRef.current;
    if (!editorInstance) return;

    const scriptSource = editorInstance.getValue();
    setStatus({ kind: 'loading' });

    // Dispose any previously-loaded sandbox before spinning up a new one —
    // a resubmit (the core §6.3 loop: "get flagged, dial overshoot, resubmit")
    // must not leak Workers.
    workerHostRef.current?.dispose();
    const host = new WorkerHost();
    workerHostRef.current = host;

    const result = await host.load(scriptSource, seed);
    if (result.ok) {
      setStatus({ kind: 'ready', name: result.name });
      onWorkerReady?.(host, result.name);
    } else {
      setStatus({ kind: 'error', message: result.error });
    }
  }

  async function handleSave(): Promise<void> {
    const editorInstance = editorInstanceRef.current;
    if (!editorInstance) return;
    const trimmedName = scriptName.trim();
    if (!trimmedName) {
      setSaveStatus({ kind: 'error', message: 'Give your script a name before saving.' });
      return;
    }
    if (!API_URL) {
      setSaveStatus({ kind: 'error', message: 'VITE_API_URL is not configured. Copy .env.example to .env and set it.' });
      return;
    }
    if (!playerId) {
      setSaveStatus({ kind: 'error', message: 'You must be logged in to save a script.' });
      return;
    }

    setSaveStatus({ kind: 'saving' });
    const source = editorInstance.getValue();
    const result = await saveScript(API_URL, playerId, trimmedName, source);
    if (!result.ok) {
      setSaveStatus({ kind: 'error', message: result.message });
      return;
    }
    setSaveStatus({ kind: 'saved' });
    onSaved?.(result.data);
  }

  /** Generate a cheat from `prompt` via the API and load the result text into the Monaco model (§9, §11). Does not submit-into-sandbox by itself — the human reviews and clicks "Run cheat" separately. */
  async function handleGenerateFromPrompt(): Promise<void> {
    const trimmed = prompt.trim();
    if (!trimmed) return;

    if (!API_URL) {
      setPromptStatus({ kind: 'error', message: 'VITE_API_URL is not configured. Copy .env.example to .env and set it.' });
      return;
    }

    setPromptStatus({ kind: 'loading' });
    const result = await requestGeneratedCheat(API_URL, trimmed);
    if (!result.ok) {
      setPromptStatus({ kind: 'error', message: result.message });
      return;
    }

    editorInstanceRef.current?.setValue(result.source);
    setPromptStatus({ kind: 'idle' });
  }

  return (
    <div className="script-editor">
      <div className="script-editor-name-bar">
        <input
          type="text"
          className="script-editor-name-input"
          value={scriptName}
          onChange={(e) => setScriptName(e.target.value)}
          placeholder="Script name"
          maxLength={128}
        />
        <button type="button" onClick={() => void handleSave()} disabled={saveStatus.kind === 'saving'}>
          {saveStatus.kind === 'saving' ? 'Saving…' : 'Save'}
        </button>
        {saveStatus.kind === 'saved' && <span className="script-editor-status script-editor-status-ready">Saved</span>}
        {saveStatus.kind === 'error' && (
          <span className="script-editor-status script-editor-status-error" role="alert">
            {saveStatus.message}
          </span>
        )}
      </div>
      <div className="cheat-editor-prompt-bar">
        <input
          type="text"
          className="cheat-editor-prompt-input"
          placeholder="Describe a cheat in one sentence… (e.g. 'aim at the nearest enemy's head, smoothed')"
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void handleGenerateFromPrompt();
          }}
          disabled={promptStatus.kind === 'loading'}
          maxLength={2000}
        />
        <button
          type="button"
          onClick={() => void handleGenerateFromPrompt()}
          disabled={promptStatus.kind === 'loading' || prompt.trim().length === 0}
        >
          {promptStatus.kind === 'loading' ? 'Generating…' : 'Generate'}
        </button>
      </div>
      {promptStatus.kind === 'error' && (
        <div className="cheat-editor-prompt-status cheat-editor-status-error" role="alert">
          {promptStatus.message}
        </div>
      )}
      <div className="cheat-editor-toolbar">
        <button type="button" onClick={() => void handleRun()} disabled={status.kind === 'loading'}>
          {status.kind === 'loading' ? 'Loading…' : 'Run cheat'}
        </button>
        {status.kind === 'ready' && <span className="cheat-editor-status cheat-editor-status-ready">Loaded: {status.name}</span>}
        {status.kind === 'error' && (
          <span className="cheat-editor-status cheat-editor-status-error" role="alert">
            {status.message}
          </span>
        )}
      </div>
      <div ref={containerRef} className="cheat-editor-monaco" />
    </div>
  );
}
