/**
 * SDK tutorial/guide page (§9/§11, Task #19 explicit requirement: "make it
 * genuinely instructive, not filler" — "this is what makes a
 * non-programmer able to play"). Lives inside the Scripts section, one tab
 * over from the editor.
 *
 * Task #29 rewrite. User feedback (verbatim): "currently the guide seems
 * really empty... maybe you can give like the 5 reference... there is
 * nothing there... also the guide... should be like a function and then
 * like function what does it do... like the sdk... currently it doesnt
 * tell the user anything." Diagnosis: the content existed but was all
 * prose — no scannable API reference, and the five reference cheats were
 * described rather than shown. This rewrite adds, above the fold:
 *   1. A jump nav so a function/cheat can be found in seconds.
 *   2. A real API reference TABLE — exact signature, what it does, what
 *      each parameter means, what it returns, and (for `act.*`) which
 *      detector signal it leaks — for all 14 SDK functions.
 *   3. The five reference cheats as actual copyable/loadable CODE, not
 *      just prose summaries (source: `referenceCheatSources.ts`, which is
 *      anti-drift-tested against `packages/sdk/reference-cheats/*.ts`).
 *
 * Grounded directly in the real SDK surface (`packages/sdk/dist/flagged.d.ts`)
 * — every claim below is backed by that file's docblocks, not invented.
 * The three primitive families (`mem`, `act`, `human`) and the progression
 * from obvious to subtle mirror the reference cheats exactly, not a
 * paraphrase.
 */

import { useState } from 'react';
import { REFERENCE_CHEAT_SOURCES } from './referenceCheatSources.js';
import { ACT_API, HUMAN_API, MEM_API, REFERENCE_TELLS, type ApiEntry } from './tutorialApiReference.js';

export interface TutorialProps {
  /** Fired when the player clicks "Load into editor" on a reference cheat's code block (§29: "the difference between reading about a cheat and running one"). */
  readonly onLoadIntoEditor?: (name: string, source: string) => void;
}

function ApiTable({ entries }: { readonly entries: readonly ApiEntry[] }): JSX.Element {
  return (
    <div className="tutorial-api-table-wrap">
      <table className="tutorial-api-table">
        <thead>
          <tr>
            <th>Signature</th>
            <th>What it does</th>
            <th>Parameters</th>
            <th>Returns</th>
            {entries.some((e) => e.leaks) && <th>Signal leaked</th>}
          </tr>
        </thead>
        <tbody>
          {entries.map((entry) => (
            <tr key={entry.signature}>
              <td className="tutorial-api-signature">
                <code>{entry.signature}</code>
              </td>
              <td>{entry.does}</td>
              <td>
                {entry.params ? (
                  <dl className="tutorial-api-params">
                    {entry.params.map((p) => (
                      <div key={p.name} className="tutorial-api-param">
                        <dt>
                          <code>{p.name}</code>
                        </dt>
                        <dd>{p.means}</dd>
                      </div>
                    ))}
                  </dl>
                ) : (
                  <span className="tutorial-api-none">—</span>
                )}
              </td>
              <td>{entry.returns}</td>
              {entries.some((e) => e.leaks) && <td className="tutorial-api-leak">{entry.leaks ?? '—'}</td>}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function ReferenceCheatCard({
  name,
  file,
  source,
  onLoadIntoEditor
}: {
  readonly name: string;
  readonly file: string;
  readonly source: string;
  readonly onLoadIntoEditor?: (name: string, source: string) => void;
}): JSX.Element {
  const [copyStatus, setCopyStatus] = useState<'idle' | 'copied' | 'error'>('idle');
  const info = REFERENCE_TELLS[name];

  async function handleCopy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(source);
      setCopyStatus('copied');
      setTimeout(() => setCopyStatus('idle'), 1500);
    } catch {
      setCopyStatus('error');
    }
  }

  return (
    <li id={`cheat-${name}`} className={`tutorial-progression-item tutorial-tier-${(info?.tier ?? '').toLowerCase()}`}>
      <div className="tutorial-progression-header">
        <span className="tutorial-progression-name">{name}</span>
        {info && <span className="tutorial-progression-tier">{info.tier}</span>}
        <span className="tutorial-progression-file">{file}</span>
      </div>
      {info && (
        <p className="tutorial-progression-tell">
          <strong>What gets it caught: </strong>
          {info.tell}
        </p>
      )}
      <div className="tutorial-code-block">
        <div className="tutorial-code-block-toolbar">
          <button type="button" onClick={() => void handleCopy()}>
            {copyStatus === 'copied' ? 'Copied' : copyStatus === 'error' ? 'Copy failed' : 'Copy'}
          </button>
          {onLoadIntoEditor && (
            <button type="button" onClick={() => onLoadIntoEditor(name, source)}>
              Load into editor
            </button>
          )}
        </div>
        <pre className="tutorial-code">{source}</pre>
      </div>
    </li>
  );
}

export function Tutorial({ onLoadIntoEditor }: TutorialProps): JSX.Element {
  return (
    <div className="tutorial">
      <h2>How to write a cheat</h2>
      <p className="tutorial-intro">
        FLAGGED is not "write an aimbot." You compose a script out of three primitive families —{' '}
        <code>mem</code> (reads), <code>act</code> (writes), <code>human</code> (laundering) — and a trained
        detector scores how organic the resulting input stream looks. There is no <code>hax.aimbot()</code>{' '}
        function; every cheat here is built from a dozen or so small primitives.
      </p>

      <nav className="tutorial-jump-nav" aria-label="Jump to section">
        <a href="#shape">Shape of a script</a>
        <a href="#mem-api">mem (reads)</a>
        <a href="#act-api">act (writes)</a>
        <a href="#human-api">human (launder)</a>
        <a href="#reference-cheats">4 reference cheats</a>
        <a href="#prompt-authoring">No-code path</a>
      </nav>

      <section className="tutorial-section" id="shape">
        <h3>The shape of every script</h3>
        <p>
          Every cheat is one object with a <code>setup()</code> and a <code>tick()</code>, run once per
          simulation tick, right before your input is sent to the server:
        </p>
        <pre className="tutorial-code">{`import { mem, act, human } from 'flagged';

export default {
  name: 'my-cheat',
  setup() {
    return {}; // persistent state, initialized once
  },
  tick(view, me, state) {
    // view  = your HONEST, line-of-sight-gated view (what you'd legitimately see)
    // me    = your own full state (never gated — it's your own player)
    // mem.* = reads that bypass the view gate entirely
    // act.* = writes that reshape YOUR input before it is sent
    // human.* = launder those writes to look organic
  }
};`}</pre>
        <p>
          Your script never asserts an outcome — it only shapes the <code>move</code>/<code>yaw</code>/
          <code>pitch</code>/<code>fire</code> intent that gets sent. The server is the sole authority on
          what actually happens. The <code>CheatScript</code> object has exactly two members:{' '}
          <code>name: string</code>, and <code>tick(view: HonestView, me: SelfView, state: unknown): void</code>{' '}
          — plus <code>setup(): TPersistent</code>, whose return value becomes <code>state</code> in every{' '}
          <code>tick()</code> call. It runs inside a hardened Web Worker (no network, no DOM, ~8ms/tick
          budget).
        </p>
      </section>

      <section className="tutorial-section" id="mem-api">
        <h3>
          <code>mem</code> — reads that bypass the view gate
        </h3>
        <p>
          Your honest client only renders enemies currently in your line of sight (<code>view.visibleEnemies</code>
          ). <code>mem</code> is the sanctioned "memory read" bypass — it always returns TRUE state, whether or
          not you could actually see it. <strong>Reads never alter your outgoing input, so they never trip
          the detector by themselves</strong> — this is the zero-suspicion, beginner-friendly half of the SDK.
        </p>
        <ApiTable entries={MEM_API} />
      </section>

      <section className="tutorial-section" id="act-api">
        <h3>
          <code>act</code> — writes that modify your own input
        </h3>
        <p>
          <code>act</code> reshapes the input YOU are about to send — never the opponent's, never a direct
          "I hit" assertion. This is where all suspicion comes from: every write leaks a distinct, real
          signal the detector is trained to look for.
        </p>
        <ApiTable entries={ACT_API} />
      </section>

      <section className="tutorial-section" id="human-api">
        <h3>
          <code>human</code> — laundering that decides whether a write survives
        </h3>
        <p>
          Every <code>act</code> write is a real signal. <code>human</code> is how you disguise it as organic
          behavior. The core loop of this whole game is: get flagged, dial your laundering up, resubmit.
        </p>
        <ApiTable entries={HUMAN_API} />
      </section>

      <section className="tutorial-section" id="reference-cheats">
        <h3>The four reference cheats — one per archetype</h3>
        <p>
          These ship as worked examples (<code>packages/sdk/reference-cheats/</code>) and as part of the
          detector's training data: one clean script per named archetype — <strong>wallhack</strong>,{' '}
          <strong>aimbot</strong>, <strong>triggerbot</strong>, <strong>spinbot</strong> — built exactly to
          what its name means, nothing pre-laundered. Every block below is the real, runnable script — copy
          it or load it straight into the editor. Want it subtler? Compose <code>human.*</code> onto any of
          these yourself; every laundering primitive above stays fully available.
        </p>
        <ol className="tutorial-progression">
          {REFERENCE_CHEAT_SOURCES.map(({ name, file, source }) => (
            <ReferenceCheatCard key={name} name={name} file={file} source={source} onLoadIntoEditor={onLoadIntoEditor} />
          ))}
        </ol>
      </section>

      <section className="tutorial-section" id="prompt-authoring">
        <h3>Fastest path to playing without writing code</h3>
        <p>
          Describe what you want in one sentence in the prompt box above the editor (e.g. "aim at the nearest
          enemy's head, smoothed, and only fire when I'd actually hit") and an LLM writes a real script
          against exactly this SDK for you. Review it, click <em>Run cheat</em>, and you're playing — no
          programming required. If you get flagged, describe a gentler version and try again.
        </p>
      </section>
    </div>
  );
}
