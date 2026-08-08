import { describe, expect, it } from 'vitest';
import { hardenGlobalScope, type HardenableGlobalScope } from './harden.js';
import { createSeededRandom } from './seededRandom.js';

/**
 * §6.4 sandbox hardening tests. This runs UNTRUSTED code, so these are
 * proofs of a real security boundary, not smoke tests. A plain object
 * stands in for the Worker's global scope — the same shape `harden.ts`
 * mutates in production (see `CheatWorker.ts`'s call site, which passes
 * `self`).
 */

function makeFakeGlobalScope(): HardenableGlobalScope & Record<string, unknown> {
  return {
    fetch: () => Promise.resolve('real network call'),
    XMLHttpRequest: class {},
    WebSocket: class {},
    importScripts: () => undefined,
    Math: { random: () => 0.123456 }
  };
}

describe('hardenGlobalScope — network/DOM escape hatches', () => {
  it('a script calling fetch() throws instead of reaching the network', () => {
    const scope = makeFakeGlobalScope();
    hardenGlobalScope(scope, () => 0.5);

    expect(() => (scope.fetch as () => unknown)()).toThrow(/disabled inside the cheat sandbox/i);
  });

  it('a script constructing XMLHttpRequest throws', () => {
    const scope = makeFakeGlobalScope();
    hardenGlobalScope(scope, () => 0.5);
    expect(() => (scope.XMLHttpRequest as () => unknown)()).toThrow();
  });

  it('a script constructing WebSocket throws', () => {
    const scope = makeFakeGlobalScope();
    hardenGlobalScope(scope, () => 0.5);
    expect(() => (scope.WebSocket as () => unknown)()).toThrow();
  });

  it('a script calling importScripts() throws', () => {
    const scope = makeFakeGlobalScope();
    hardenGlobalScope(scope, () => 0.5);
    expect(() => (scope.importScripts as () => unknown)()).toThrow();
  });

  it('blocked properties are non-writable — a script cannot un-block itself by reassigning fetch', () => {
    const scope = makeFakeGlobalScope();
    hardenGlobalScope(scope, () => 0.5);
    expect(() => {
      'use strict';
      scope.fetch = () => Promise.resolve('escaped');
    }).toThrow();
    // Even a non-strict silent-fail reassignment attempt must not change behavior.
    try {
      scope.fetch = () => Promise.resolve('escaped');
    } catch {
      /* strict-mode throw is fine too */
    }
    expect(() => (scope.fetch as () => unknown)()).toThrow(/disabled inside the cheat sandbox/i);
  });

  it('blocked properties are non-configurable — a script cannot delete them to reach an outer fetch', () => {
    const scope = makeFakeGlobalScope();
    hardenGlobalScope(scope, () => 0.5);
    expect(Object.getOwnPropertyDescriptor(scope, 'fetch')?.configurable).toBe(false);
  });

  it('SharedArrayBuffer is not exposed after hardening, if it existed before', () => {
    const scope = makeFakeGlobalScope();
    (scope as Record<string, unknown>).SharedArrayBuffer = class {};
    hardenGlobalScope(scope, () => 0.5);
    expect(scope.SharedArrayBuffer).toBeUndefined();
  });
});

describe('hardenGlobalScope — Math.random replacement', () => {
  it('replaces Math.random with the supplied deterministic function', () => {
    const scope = makeFakeGlobalScope();
    hardenGlobalScope(scope, () => 0.42);
    expect(scope.Math.random()).toBe(0.42);
    expect(scope.Math.random()).toBe(0.42);
  });

  it('is wired to the seeded PRNG end-to-end: fixed seed => deterministic sequence', () => {
    const scopeA = makeFakeGlobalScope();
    const seededA = createSeededRandom(2026);
    hardenGlobalScope(scopeA, seededA.next);

    const scopeB = makeFakeGlobalScope();
    const seededB = createSeededRandom(2026);
    hardenGlobalScope(scopeB, seededB.next);

    const seqA = Array.from({ length: 25 }, () => scopeA.Math.random());
    const seqB = Array.from({ length: 25 }, () => scopeB.Math.random());
    expect(seqA).toEqual(seqB);

    // Sanity: it is not a degenerate constant stream.
    expect(new Set(seqA).size).toBeGreaterThan(1);
  });

  it('different seeds diverge, proving the replacement is genuinely seed-driven', () => {
    const scopeA = makeFakeGlobalScope();
    hardenGlobalScope(scopeA, createSeededRandom(1).next);
    const scopeB = makeFakeGlobalScope();
    hardenGlobalScope(scopeB, createSeededRandom(2).next);

    const seqA = Array.from({ length: 10 }, () => scopeA.Math.random());
    const seqB = Array.from({ length: 10 }, () => scopeB.Math.random());
    expect(seqA).not.toEqual(seqB);
  });
});
