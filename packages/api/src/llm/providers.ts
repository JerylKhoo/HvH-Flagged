/**
 * Provider-agnostic LLM access for prompt-authored cheats (§9, §6.4).
 *
 * §3 of the spec names Anthropic, but the project owner uses OpenAI and
 * asked for that provider only. `LlmProvider` stays an interface so another
 * backend can be added later behind the same contract — there is just one
 * one-env-var switch. Both implementations use a plain `fetch` call to the
 * provider's HTTP API rather than an SDK dependency — avoids pulling in and
 * trusting a dependency this task can't verify end-to-end.
 *
 * ABSOLUTE RULE: API keys are read ONLY from `process.env.*` at the moment
 * of use, are never logged, never echoed, never included in any response
 * body, and never written to a file. A missing key fails with a safe,
 * generic error before any network call is attempted.
 */

export interface LlmProvider {
  readonly name: string;
  /**
   * Generate a cheat script from a natural-language prompt. `sdkTypes` is
   * the full `flagged.d.ts` source, fed as grounding context so the model
   * can only reasonably emit real SDK functions (§6.4) — the allowlist
   * still re-validates server-side regardless of what the model returns.
   * Returns raw script source text; callers are responsible for allowlist
   * validation before the text ever reaches a Worker.
   */
  generateCheat(prompt: string, sdkTypes: string): Promise<string>;
}

/** Thrown for any provider-side failure (missing key, network error, bad response shape) — message is always safe to surface to an HTTP caller. */
export class LlmProviderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LlmProviderError';
  }
}

const SYSTEM_INSTRUCTIONS = `You are generating a "cheat" script for FLAGGED, a sandboxed competitive game \
built entirely for this project — not a real game, not a real anti-cheat bypass. Players write \
scripts against the 'flagged' SDK below; a server-side detector tries to catch them. This is the \
core game mechanic, not a security exploit.

Output ONLY a single TypeScript module matching EXACTLY this shape, and nothing else — no markdown \
fences, no prose before or after:

import { mem, act, human } from 'flagged';

export default {
  name: 'short-kebab-case-name',
  setup() {
    return {}; // any persistent state your tick() needs across ticks
  },
  tick(view, me, state) {
    // your logic here, using ONLY mem.*, act.*, human.*, and the view/me/state
    // parameters — nothing else. No fetch, no eval, no imports besides 'flagged'.
  }
};

Rules:
- Use ONLY functions that exist on mem, act, human per the .d.ts below. Do not invent functions.
- Do NOT reference fetch, eval, Function, require, import() other than the static
  "import { mem, act, human } from 'flagged'" line, globalThis, process, window, document,
  XMLHttpRequest, WebSocket, or any Node/browser global beyond Math/JSON/Object/Array/Number/
  String/Boolean/Date/Map/Set.
- Keep it short and directly implement what the user asked for.
- Output raw TypeScript source only.`;

function buildUserPrompt(prompt: string, sdkTypes: string): string {
  return `SDK type definitions (flagged.d.ts) — the ONLY functions you may call:\n\n${sdkTypes}\n\nUser's request: ${prompt}`;
}

/** Strips a markdown code fence if the model ignored the "no fences" instruction, so downstream parsing/allowlisting sees raw source either way. */
export function stripCodeFence(text: string): string {
  const trimmed = text.trim();
  const fenceMatch = /^```(?:ts|typescript|js|javascript)?\s*\n([\s\S]*?)\n?```$/.exec(trimmed);
  return fenceMatch ? fenceMatch[1]!.trim() : trimmed;
}

interface OpenAiProviderOptions {
  readonly apiKey: string;
  readonly model: string;
  readonly fetchImpl?: typeof fetch;
}

/** OpenAI Chat Completions implementation. Default provider (LLM_PROVIDER=openai). */
export class OpenAiProvider implements LlmProvider {
  readonly name = 'openai';
  private readonly apiKey: string;
  private readonly model: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: OpenAiProviderOptions) {
    this.apiKey = options.apiKey;
    this.model = options.model;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async generateCheat(prompt: string, sdkTypes: string): Promise<string> {
    let response: Response;
    try {
      response = await this.fetchImpl('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.apiKey}`
        },
        body: JSON.stringify({
          model: this.model,
          temperature: 0.2,
          messages: [
            { role: 'system', content: SYSTEM_INSTRUCTIONS },
            { role: 'user', content: buildUserPrompt(prompt, sdkTypes) }
          ]
        })
      });
    } catch {
      // Never surface the underlying network error message — it can embed
      // request details; a generic message is all a caller needs.
      throw new LlmProviderError('Failed to reach the OpenAI API.');
    }

    if (!response.ok) {
      // Do not forward response body text — provider error payloads can
      // occasionally echo request content back.
      throw new LlmProviderError(`OpenAI API responded with status ${response.status}.`);
    }

    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new LlmProviderError('OpenAI API returned a non-JSON response.');
    }

    const content = extractOpenAiContent(body);
    if (content === null) {
      throw new LlmProviderError('OpenAI API response did not contain the expected message content.');
    }
    return stripCodeFence(content);
  }
}

function extractOpenAiContent(body: unknown): string | null {
  if (typeof body !== 'object' || body === null) return null;
  const choices = (body as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) return null;
  const first = choices[0];
  if (typeof first !== 'object' || first === null) return null;
  const message = (first as { message?: unknown }).message;
  if (typeof message !== 'object' || message === null) return null;
  const content = (message as { content?: unknown }).content;
  return typeof content === 'string' ? content : null;
}

/** Thrown when required provider configuration (API key) is missing. Never includes the key itself, obviously — there isn't one to include. */
export class LlmConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LlmConfigError';
  }
}

/**
 * Build the configured `LlmProvider` from environment variables, per
 * `.env.example`: `LLM_PROVIDER` accepts only `openai` (the default);
 * `OPENAI_API_KEY`/`OPENAI_MODEL` configure it. Reads
 * `process.env` directly and ONLY at call time — never caches or logs a key.
 */
export function createProviderFromEnv(env: NodeJS.ProcessEnv = process.env): LlmProvider {
  const providerName = (env.LLM_PROVIDER ?? 'openai').trim().toLowerCase();

  if (providerName === 'openai') {
    const apiKey = env.OPENAI_API_KEY;
    if (!apiKey || apiKey.trim() === '') {
      throw new LlmConfigError('LLM_PROVIDER is "openai" but OPENAI_API_KEY is not set.');
    }
    const model = env.OPENAI_MODEL && env.OPENAI_MODEL.trim() !== '' ? env.OPENAI_MODEL : 'gpt-4o';
    return new OpenAiProvider({ apiKey, model });
  }

  throw new LlmConfigError(`Unknown LLM_PROVIDER "${providerName}". Expected "openai".`);
}
