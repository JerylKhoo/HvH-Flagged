/// <reference types="vite/client" />

/**
 * Ambient module declaration for Vite's `?raw` import suffix, used by
 * `Editor.tsx` to inline `packages/sdk/dist/flagged.d.ts`'s text into the
 * bundle at build time (§6.4: "load into Monaco via addExtraLib, no
 * install"). Vite handles the `?raw` loader for any extension already;
 * TypeScript just needs to know the resulting module shape is `{ default:
 * string }`. Scoped specifically to `*.d.ts?raw` (rather than a blanket
 * `*?raw`) so importing a REAL `.ts` module's source as text — which would
 * almost certainly be a mistake — still gets a real type error instead of
 * silently matching this declaration.
 */
declare module '*.d.ts?raw' {
  const content: string;
  export default content;
}
