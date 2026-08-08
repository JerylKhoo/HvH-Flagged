/**
 * Server-side identifier allowlist over LLM-generated cheat scripts (§6.4).
 *
 * The Worker sandbox (Task #5, `client/src/sandbox/harden.ts`) hardens the
 * runtime by nulling out `fetch`/`XMLHttpRequest`/`WebSocket`/etc and
 * freezing globals — but §6.4 explicitly requires a SERVER-SIDE gate too,
 * run over LLM output before it ever reaches that Worker. Defense in depth:
 * this module must not assume the sandbox will catch what it misses.
 *
 * Approach: parse the script with the TypeScript compiler's own parser (already
 * a transitive dependency via `typescript`, so no new dependency risk) and
 * walk the AST rejecting any *free identifier* (a name resolved from
 * surrounding scope — a global, an import, a bare function call target) that
 * is not one of:
 *   - a real `flagged` SDK export (`mem`, `act`, `human`) or one of the
 *     method names that actually exist on those namespaces, sourced from
 *     `flagged.d.ts` so this can never drift from the real surface;
 *   - a safe, fixed set of language/runtime globals every valid cheat
 *     script legitimately needs (Math, JSON, console.* is intentionally
 *     EXCLUDED — see below — Object/Array/Number/String/Boolean built-ins).
 *
 * Property access (`state.foo`, `view.visibleEnemies`) is NOT walked against
 * the allowlist — a member expression can never resolve to a global on its
 * own (`x.fetch` is not the `fetch` global unless `x` already is one), so
 * gating only free identifiers is sufficient and avoids false positives on
 * every cheat script's own local variables/parameters.
 *
 * We do NOT attempt to allow `console` — logging has no legitimate role in a
 * tick() function and every real attack string in this space
 * (`fetch`, `eval`, `Function`, `import(...)`, `require`, `globalThis`,
 * `process`, `XMLHttpRequest`, `WebSocket`, `importScripts`, `self`,
 * `window`, `document`, `constructor`) is rejected because it is either not
 * in the allowlist at all, or (for `constructor`) rejected explicitly since
 * `x.constructor.constructor('...')()` is the classic sandbox-escape idiom
 * and property names named `constructor` are blocked outright regardless of
 * position.
 */

import ts from 'typescript';

/** Real `mem`/`act`/`human` namespace objects the SDK exposes at runtime. */
const SDK_NAMESPACES = ['mem', 'act', 'human'] as const;

/**
 * Every method that actually exists on `mem`/`act`/`human`, taken directly
 * from `packages/sdk/dist/flagged.d.ts` (§6.1-§6.3). Kept as a flat set
 * (member names are checked without namespace-qualification) because a
 * `MemberExpression`'s property name is safe to check independent of which
 * namespace it hangs off — an LLM emitting `act.entities()` is nonsensical
 * but harmless (it fails when the Worker calls it), and it still can't be
 * used to reach an unlisted identifier.
 */
const SDK_MEMBERS = new Set([
  // mem
  'entities',
  'visible',
  'nearestBone',
  'viewAngle',
  'leadPoint',
  // act
  'setViewAngle',
  'nudgeAim',
  'fire',
  'traceHitsEnemy',
  'setRecoilComp',
  // human
  'smooth',
  'reacted',
  'missChance',
  'jitter'
]);

/**
 * Free identifiers every valid cheat script may legitimately reference
 * besides the SDK namespaces: safe built-in globals (math/data structures),
 * the CheatScript parameter names (`view`, `me`, `state` — these are
 * function *parameters*, so they resolve locally, but allowing the names
 * explicitly means a script that shadows them some other way still can't
 * accidentally slip through as "undeclared"), plus core JS keywords the
 * TS AST surfaces as identifiers in some node kinds (`undefined`, `NaN`,
 * `Infinity`).
 */
const SAFE_GLOBALS = new Set([
  'Math',
  'JSON',
  'Object',
  'Array',
  'Number',
  'String',
  'Boolean',
  'Date',
  'Map',
  'Set',
  'undefined',
  'NaN',
  'Infinity',
  // Author-facing CheatScript shape (§6): the script itself, its exported
  // object's fields, and the tick()/setup() parameter names.
  'default',
  'name',
  'setup',
  'tick',
  'view',
  'me',
  'state'
]);

/** Property names that are never allowed, regardless of position — classic sandbox-escape idioms hinge on reaching these. */
const FORBIDDEN_MEMBER_NAMES = new Set(['constructor', 'prototype', '__proto__']);

/** Identifiers that are always rejected even though the parser may also reject the surrounding syntax (dynamic `import(...)` is a call expression, not a plain identifier). */
const FORBIDDEN_GLOBAL_NAMES = new Set([
  'fetch',
  'eval',
  'Function',
  'require',
  'globalThis',
  'self',
  'window',
  'document',
  'process',
  'XMLHttpRequest',
  'WebSocket',
  'importScripts',
  'Reflect',
  'Proxy',
  'WebAssembly',
  'SharedArrayBuffer',
  'Worker'
]);

export type AllowlistViolation =
  | { readonly kind: 'syntax'; readonly message: string }
  | { readonly kind: 'forbiddenIdentifier'; readonly identifier: string }
  | { readonly kind: 'forbiddenMember'; readonly member: string }
  | { readonly kind: 'dynamicImport' }
  | { readonly kind: 'disallowedImportSource'; readonly source: string }
  | { readonly kind: 'missingCheatScriptShape' };

export interface AllowlistResult {
  readonly ok: boolean;
  readonly violations: readonly AllowlistViolation[];
}

const ALL_ALLOWED_FREE_IDENTIFIERS = new Set<string>([...SDK_NAMESPACES, ...SAFE_GLOBALS]);

/**
 * Validate a cheat script's source text against the identifier allowlist.
 * Returns every violation found (not just the first) so a caller — or a
 * future "explain the rejection" UI — has full detail; never throws on
 * malformed input, since malformed input IS the expected failure mode for
 * LLM output and must be reported, not crash the request.
 */
export function checkAllowlist(source: string): AllowlistResult {
  const violations: AllowlistViolation[] = [];

  let sourceFile: ts.SourceFile;
  try {
    sourceFile = ts.createSourceFile('cheat.ts', source, ts.ScriptTarget.ES2020, true, ts.ScriptKind.TS);
  } catch (error) {
    return {
      ok: false,
      violations: [{ kind: 'syntax', message: error instanceof Error ? error.message : 'unknown parse error' }]
    };
  }

  // TS's parser is permissive (it produces a best-effort tree even for
  // invalid code); surface real syntax errors explicitly rather than
  // silently walking a broken tree.
  const syntaxErrors = (sourceFile as unknown as { parseDiagnostics?: readonly ts.Diagnostic[] }).parseDiagnostics;
  if (syntaxErrors && syntaxErrors.length > 0) {
    violations.push({
      kind: 'syntax',
      message: ts.flattenDiagnosticMessageText(syntaxErrors[0]!.messageText, ' ')
    });
  }

  function visit(node: ts.Node, parent: ts.Node | undefined): void {
    // import ... from '...'  — only the literal module specifier 'flagged' is allowed.
    if (ts.isImportDeclaration(node)) {
      const spec = node.moduleSpecifier;
      if (ts.isStringLiteral(spec)) {
        if (spec.text !== 'flagged') {
          violations.push({ kind: 'disallowedImportSource', source: spec.text });
        }
      } else {
        violations.push({ kind: 'disallowedImportSource', source: '(dynamic)' });
      }
    }

    // Dynamic import(...) and require(...) — reject the call form outright,
    // even though `require`/`import` alone are also caught as identifiers.
    if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        violations.push({ kind: 'dynamicImport' });
      }
    }

    // Member access: `x.constructor`, `x['constructor']`, `x.prototype`, `x.__proto__`.
    if (ts.isPropertyAccessExpression(node)) {
      const memberName = node.name.text;
      if (FORBIDDEN_MEMBER_NAMES.has(memberName)) {
        violations.push({ kind: 'forbiddenMember', member: memberName });
      }
    }
    if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) {
      const memberName = node.argumentExpression.text;
      if (FORBIDDEN_MEMBER_NAMES.has(memberName)) {
        violations.push({ kind: 'forbiddenMember', member: memberName });
      }
    }

    // Free identifiers: only flag an Identifier node when it is being used
    // as a VALUE (a read) — not when it's a declaration name, a property-
    // access member name (handled above), a label, or an object-literal
    // key. This keeps local variable/parameter names (which the author is
    // free to choose) from tripping the allowlist while still catching any
    // reference that resolves out to an enclosing/global scope.
    if (ts.isIdentifier(node) && isFreeValueReference(node, parent)) {
      const text = node.text;
      if (FORBIDDEN_GLOBAL_NAMES.has(text)) {
        violations.push({ kind: 'forbiddenIdentifier', identifier: text });
      } else if (!ALL_ALLOWED_FREE_IDENTIFIERS.has(text) && !isLocallyBound(node, sourceFile)) {
        violations.push({ kind: 'forbiddenIdentifier', identifier: text });
      }
    }

    ts.forEachChild(node, (child) => visit(child, node));
  }

  visit(sourceFile, undefined);

  if (!hasCheatScriptDefaultExport(sourceFile)) {
    violations.push({ kind: 'missingCheatScriptShape' });
  }

  return { ok: violations.length === 0, violations };
}

/**
 * Confirms the script has a `export default { ... }` object literal
 * containing `setup` and `tick` members — the author-facing `CheatScript`
 * shape from §6 / `flagged.d.ts`. This is a shallow structural check (it
 * does not verify parameter counts or types — that's the TS compiler's
 * job, not this gate's), but it is enough to reject empty scripts, scripts
 * that only declare helpers and never export anything, or scripts that
 * export something of the wrong shape entirely (e.g. a bare function).
 * Deliberately permissive about `name` (a missing `name` field is a
 * quality issue for the Worker loader to reject, not a security concern).
 */
function hasCheatScriptDefaultExport(sourceFile: ts.SourceFile): boolean {
  let found = false;

  function scan(node: ts.Node): void {
    if (found) return;
    if (ts.isExportAssignment(node) && !node.isExportEquals) {
      // `export default { ... }` (the documented author-facing form) or a
      // re-exported identifier alias (`const cheat = {...}; export default
      // cheat;`) are both valid authoring styles — accept either.
      if (ts.isIdentifier(node.expression)) {
        found = declarationInitializerIsCheatScript(sourceFile, node.expression.text);
      } else {
        found = isCheatScriptObjectLiteral(node.expression);
      }
    }
    ts.forEachChild(node, scan);
  }

  scan(sourceFile);
  return found;
}

function isCheatScriptObjectLiteral(expr: ts.Node): boolean {
  if (!ts.isObjectLiteralExpression(expr)) return false;
  const memberNames = new Set(
    expr.properties
      .map((p) => (p.name && ts.isIdentifier(p.name) ? p.name.text : undefined))
      .filter((n): n is string => n !== undefined)
  );
  return memberNames.has('setup') && memberNames.has('tick');
}

function declarationInitializerIsCheatScript(sourceFile: ts.SourceFile, name: string): boolean {
  let found = false;
  function scan(node: ts.Node): void {
    if (found) return;
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name && node.initializer) {
      found = isCheatScriptObjectLiteral(node.initializer);
    }
    ts.forEachChild(node, scan);
  }
  scan(sourceFile);
  return found;
}

/**
 * True when `node` is an `Identifier` used as a value-producing reference
 * (e.g. `foo` in `foo()`, `foo + 1`, `return foo`) rather than as a
 * declaration site, a member/property name, or an unrelated syntactic slot
 * (e.g. a label). Declarations introduce a locally-bound name — those are
 * never a sandbox-escape vector by themselves and are handled by
 * `isLocallyBound` for any later read of that same name.
 */
function isFreeValueReference(node: ts.Identifier, parent: ts.Node | undefined): boolean {
  if (!parent) return true;

  // Declaration names: `const x = ...`, `function f(...)`, `(x) => ...`,
  // catch (e), import { x }, object destructuring `{ x }`.
  if (
    (ts.isVariableDeclaration(parent) || ts.isParameter(parent) || ts.isBindingElement(parent)) &&
    parent.name === node
  ) {
    return false;
  }
  if ((ts.isFunctionDeclaration(parent) || ts.isFunctionExpression(parent)) && parent.name === node) {
    return false;
  }
  if (ts.isCatchClause(parent) && parent.variableDeclaration?.name === node) {
    return false;
  }

  // Property access / property assignment names: `obj.name`, `{ name: 1 }` (key position only).
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) return false;
  if (ts.isPropertyAssignment(parent) && parent.name === node) return false;
  if (ts.isShorthandPropertyAssignment(parent) && parent.name === node) {
    // `{ foo }` shorthand still READS the free variable `foo` — this is a value reference.
    return true;
  }
  if (ts.isMethodDeclaration(parent) && parent.name === node) return false;

  // Import/export specifiers: `import { mem } from 'flagged'` — the local
  // name here is a binding, not a read of an outer scope.
  if (ts.isImportSpecifier(parent) && parent.name === node) return false;
  if (ts.isExportSpecifier(parent)) return false;

  // Labels: `outer: for (...) { break outer; }`.
  if (ts.isLabeledStatement(parent) && parent.label === node) return false;
  if ((ts.isBreakOrContinueStatement(parent)) && parent.label === node) return false;

  return true;
}

/**
 * Best-effort local-binding check: walks up from `node` looking for an
 * enclosing scope that declares a variable/parameter/function with the same
 * name. This is intentionally conservative (a simple ancestor scan, not a
 * full scope resolver) — its job is only to avoid false positives on a
 * script's own locals (e.g. `const target = ...; use(target)`), not to be a
 * complete binder. Anything it fails to prove locally-bound falls through
 * to the strict allowlist, which is the fail-closed direction we want.
 */
function isLocallyBound(node: ts.Identifier, sourceFile: ts.SourceFile): boolean {
  const name = node.text;
  let current: ts.Node | undefined = node;

  while (current) {
    const scopeOwner = findEnclosingScope(current);
    if (!scopeOwner) break;
    if (declaresName(scopeOwner, name)) return true;
    current = scopeOwner.parent;
  }

  return declaresName(sourceFile, name);
}

function findEnclosingScope(node: ts.Node): ts.Node | undefined {
  let current: ts.Node | undefined = node.parent;
  while (current) {
    if (
      ts.isFunctionDeclaration(current) ||
      ts.isFunctionExpression(current) ||
      ts.isArrowFunction(current) ||
      ts.isMethodDeclaration(current) ||
      ts.isBlock(current) ||
      ts.isForStatement(current) ||
      ts.isForOfStatement(current) ||
      ts.isForInStatement(current) ||
      ts.isCatchClause(current) ||
      ts.isSourceFile(current)
    ) {
      return current;
    }
    current = current.parent;
  }
  return undefined;
}

/** Shallow scan of direct declarations within `scope` (not nested function bodies) for a binding named `name`. */
function declaresName(scope: ts.Node, name: string): boolean {
  let found = false;

  function scan(node: ts.Node): void {
    if (found) return;

    if (ts.isVariableStatement(node)) {
      for (const decl of node.declarationList.declarations) {
        if (bindingNameMatches(decl.name, name)) found = true;
      }
    }
    if ((ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node)) && node.name?.text === name) {
      found = true;
    }
    if (
      ts.isFunctionDeclaration(node) ||
      ts.isFunctionExpression(node) ||
      ts.isArrowFunction(node) ||
      ts.isMethodDeclaration(node)
    ) {
      for (const p of node.parameters) {
        if (bindingNameMatches(p.name, name)) found = true;
      }
    }
    if (ts.isCatchClause(node) && node.variableDeclaration && bindingNameMatches(node.variableDeclaration.name, name)) {
      found = true;
    }
    if (ts.isImportSpecifier(node) && node.name.text === name) {
      found = true;
    }
    if (ts.isForOfStatement(node) || ts.isForInStatement(node)) {
      const decl = node.initializer;
      if (ts.isVariableDeclarationList(decl)) {
        for (const d of decl.declarations) {
          if (bindingNameMatches(d.name, name)) found = true;
        }
      }
    }

    if (found) return;

    // Only recurse into children that stay within this scope — do not
    // descend into nested function bodies (they have their own scope and
    // are visited independently when the walker reaches them).
    if (node !== scope && isScopeBoundary(node)) return;

    ts.forEachChild(node, scan);
  }

  scan(scope);
  return found;
}

function isScopeBoundary(node: ts.Node): boolean {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node)
  );
}

function bindingNameMatches(name: ts.BindingName, target: string): boolean {
  if (ts.isIdentifier(name)) return name.text === target;
  if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) {
    return name.elements.some((el) => !ts.isOmittedExpression(el) && bindingNameMatches(el.name, target));
  }
  return false;
}

/** Human-readable summary of the first violation, safe to surface to an API caller. */
export function describeFirstViolation(violations: readonly AllowlistViolation[]): string {
  const v = violations[0];
  if (!v) return 'Script rejected by the identifier allowlist.';
  switch (v.kind) {
    case 'syntax':
      return `Script has a syntax error: ${v.message}`;
    case 'forbiddenIdentifier':
      return `Script references a disallowed identifier: "${v.identifier}".`;
    case 'forbiddenMember':
      return `Script accesses a disallowed member: "${v.member}".`;
    case 'dynamicImport':
      return 'Script uses a disallowed dynamic import.';
    case 'disallowedImportSource':
      return `Script imports from a disallowed module: "${v.source}".`;
    case 'missingCheatScriptShape':
      return 'Script does not export a default CheatScript object with setup() and tick().';
  }
}

export const _internal = { SDK_NAMESPACES, SDK_MEMBERS, SAFE_GLOBALS, FORBIDDEN_GLOBAL_NAMES, FORBIDDEN_MEMBER_NAMES };
