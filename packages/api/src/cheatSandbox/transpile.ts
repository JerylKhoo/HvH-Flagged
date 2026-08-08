/**
 * Turn a submitted `CheatScript`'s TypeScript source text into something
 * `node:vm` can execute (Task #16, §6.4's Node-side equivalent).
 *
 * Submitted scripts are authored exactly like Monaco/the LLM produce them
 * (see `packages/api/src/llm/providers.ts`'s system prompt and
 * `test/llm.route.test.ts`'s `VALID_CHEAT_SOURCE`):
 *
 *   import { mem, act, human } from 'flagged';
 *   export default { name: '...', setup() {...}, tick(view, me, state) {...} };
 *
 * `node:vm` runs plain JS, not TS or ES modules, so two things happen here:
 *   1. `ts.transpileModule` strips types and lowers `import`/`export` to
 *      CommonJS (`require`/`module.exports`), reusing the `typescript`
 *      package already a dependency of this workspace (same approach
 *      `llm/allowlist.ts` takes to parsing) — no new dependency risk.
 *   2. The transpiled `require('flagged')` call is satisfied by a `require`
 *      shim installed in the VM context (see `context.ts`) that returns
 *      the tick's live `{ mem, act, human }` bindings — never a real
 *      module resolver, so no other module specifier can resolve to
 *      anything (§6.4 "no require").
 *
 * This module only compiles source to a runnable function body — it does
 * NOT execute anything. Execution (with the frozen context + time budget)
 * is `runner.ts`'s job, kept separate so compilation (parse errors) and
 * execution (throw/timeout forfeits) are distinguishable failure modes.
 */

import ts from 'typescript';

export interface TranspileResult {
  readonly ok: true;
  readonly code: string;
}

export interface TranspileError {
  readonly ok: false;
  readonly error: string;
}

/**
 * Transpile TS/ESM cheat source into CommonJS JS source runnable inside a
 * `vm.Script`. Never throws — a malformed script is an expected, reportable
 * failure mode (the script author's bug), not a host crash.
 */
export function transpileCheatSource(source: string): TranspileResult | TranspileError {
  try {
    const output = ts.transpileModule(source, {
      compilerOptions: {
        target: ts.ScriptTarget.ES2020,
        module: ts.ModuleKind.CommonJS,
        esModuleInterop: true,
        strict: false,
        // Untrusted source: never let a submitted script influence output
        // file paths or emit multiple files. transpileModule always
        // produces exactly one in-memory output regardless of these, but
        // set explicitly for clarity/future-proofing.
        noEmitOnError: false,
        isolatedModules: true
      },
      reportDiagnostics: true
    });

    const diagnostics = output.diagnostics ?? [];
    const fatal = diagnostics.filter((d) => d.category === ts.DiagnosticCategory.Error);
    if (fatal.length > 0) {
      const message = ts.flattenDiagnosticMessageText(fatal[0]!.messageText, ' ');
      return { ok: false, error: `cheat script failed to compile: ${message}` };
    }

    return { ok: true, code: output.outputText };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `cheat script failed to compile: ${message}` };
  }
}
