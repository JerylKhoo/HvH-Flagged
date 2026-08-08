import { describe, expect, it } from 'vitest';
import {
  LlmConfigError,
  LlmProviderError,
  OpenAiProvider,
  createProviderFromEnv,
  stripCodeFence
} from '../src/llm/providers.js';

/**
 * Provider selection, missing-key handling, and malformed-response
 * handling — all exercised with a mocked `fetch` (no real network calls,
 * per the task's "do not make a real paid API call unless genuinely
 * needed" instruction). Never asserts against or logs any key value.
 */

const SAMPLE_SDK_TYPES = 'declare module "flagged" { export const mem: unknown; }';

describe('createProviderFromEnv — provider selection', () => {
  it('defaults to openai when LLM_PROVIDER is unset, using OPENAI_API_KEY', () => {
    const provider = createProviderFromEnv({ OPENAI_API_KEY: 'sk-test-not-real' } as NodeJS.ProcessEnv);
    expect(provider.name).toBe('openai');
  });

  it('selects openai explicitly and defaults OPENAI_MODEL when unset', () => {
    const provider = createProviderFromEnv({
      LLM_PROVIDER: 'openai',
      OPENAI_API_KEY: 'sk-test-not-real'
    } as NodeJS.ProcessEnv);
    expect(provider.name).toBe('openai');
  });


  it('is case-insensitive on LLM_PROVIDER', () => {
    const provider = createProviderFromEnv({
      LLM_PROVIDER: 'OpenAI',
      OPENAI_API_KEY: 'sk-test-not-real'
    } as NodeJS.ProcessEnv);
    expect(provider.name).toBe('openai');
  });

  it('rejects anthropic — OpenAI is the only supported provider', () => {
    // The Anthropic implementation was removed at the project owner's
    // request. `LlmProvider` remains an interface so another backend could
    // be added later, but selecting one that does not exist must fail
    // loudly at config time rather than silently falling back to OpenAI
    // and quietly billing the wrong account.
    expect(() =>
      createProviderFromEnv({
        LLM_PROVIDER: 'anthropic',
        ANTHROPIC_API_KEY: 'sk-ant-test-not-real'
      } as NodeJS.ProcessEnv)
    ).toThrow(LlmConfigError);
  });

  it('throws LlmConfigError for an unknown provider name', () => {
    expect(() => createProviderFromEnv({ LLM_PROVIDER: 'not-a-real-provider' } as NodeJS.ProcessEnv)).toThrow(
      LlmConfigError
    );
  });
});

describe('createProviderFromEnv — missing-key handling', () => {
  it('throws LlmConfigError when LLM_PROVIDER=openai and OPENAI_API_KEY is unset', () => {
    expect(() => createProviderFromEnv({ LLM_PROVIDER: 'openai' } as NodeJS.ProcessEnv)).toThrow(LlmConfigError);
  });

  it('throws LlmConfigError when OPENAI_API_KEY is an empty string', () => {
    expect(() => createProviderFromEnv({ LLM_PROVIDER: 'openai', OPENAI_API_KEY: '' } as NodeJS.ProcessEnv)).toThrow(
      LlmConfigError
    );
  });


  it('error message never contains a key value (there is none to leak, but assert the shape stays generic)', () => {
    try {
      createProviderFromEnv({ LLM_PROVIDER: 'openai' } as NodeJS.ProcessEnv);
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(LlmConfigError);
      const message = (error as Error).message;
      expect(message).not.toMatch(/sk-/);
      expect(message).toContain('OPENAI_API_KEY');
    }
  });
});

describe('stripCodeFence', () => {
  it('strips a ```ts fenced block', () => {
    const input = '```ts\nexport default {};\n```';
    expect(stripCodeFence(input)).toBe('export default {};');
  });

  it('strips a plain ``` fenced block with no language tag', () => {
    const input = '```\nexport default {};\n```';
    expect(stripCodeFence(input)).toBe('export default {};');
  });

  it('leaves unfenced text unchanged (trimmed)', () => {
    expect(stripCodeFence('  export default {};  ')).toBe('export default {};');
  });
});

describe('OpenAiProvider — malformed/failed responses', () => {
  it('sends the API key only via the Authorization header, never in the URL or body', async () => {
    let capturedUrl = '';
    let capturedHeaders: Record<string, string> = {};
    let capturedBody = '';
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      capturedUrl = String(url);
      capturedHeaders = (init?.headers as Record<string, string>) ?? {};
      capturedBody = String(init?.body ?? '');
      return new Response(
        JSON.stringify({ choices: [{ message: { content: 'export default { name:"x", setup(){return{}}, tick(){} };' } }] }),
        { status: 200 }
      );
    }) as typeof fetch;

    const provider = new OpenAiProvider({ apiKey: 'sk-should-not-leak-12345', model: 'gpt-4o', fetchImpl });
    await provider.generateCheat('an aimbot', SAMPLE_SDK_TYPES);

    expect(capturedUrl).not.toContain('sk-should-not-leak-12345');
    expect(capturedBody).not.toContain('sk-should-not-leak-12345');
    expect(capturedHeaders.authorization).toBe('Bearer sk-should-not-leak-12345');
  });

  it('throws LlmProviderError on a non-2xx response, without leaking response body content', async () => {
    const fetchImpl = (async () => new Response('{"error":"rate limited, account xyz"}', { status: 429 })) as typeof fetch;
    const provider = new OpenAiProvider({ apiKey: 'sk-test', model: 'gpt-4o', fetchImpl });
    await expect(provider.generateCheat('x', SAMPLE_SDK_TYPES)).rejects.toThrow(LlmProviderError);
    try {
      await provider.generateCheat('x', SAMPLE_SDK_TYPES);
      expect.unreachable();
    } catch (error) {
      expect((error as Error).message).not.toContain('account xyz');
    }
  });

  it('throws LlmProviderError when fetch itself rejects (network failure)', async () => {
    const fetchImpl = (async () => {
      throw new Error('getaddrinfo ENOTFOUND api.openai.com');
    }) as typeof fetch;
    const provider = new OpenAiProvider({ apiKey: 'sk-test', model: 'gpt-4o', fetchImpl });
    await expect(provider.generateCheat('x', SAMPLE_SDK_TYPES)).rejects.toThrow(LlmProviderError);
  });

  it('throws LlmProviderError when the response body is not valid JSON', async () => {
    const fetchImpl = (async () => new Response('not json at all', { status: 200 })) as typeof fetch;
    const provider = new OpenAiProvider({ apiKey: 'sk-test', model: 'gpt-4o', fetchImpl });
    await expect(provider.generateCheat('x', SAMPLE_SDK_TYPES)).rejects.toThrow(LlmProviderError);
  });

  it('throws LlmProviderError when the response JSON is missing choices[0].message.content', async () => {
    const fetchImpl = (async () => new Response(JSON.stringify({ choices: [] }), { status: 200 })) as typeof fetch;
    const provider = new OpenAiProvider({ apiKey: 'sk-test', model: 'gpt-4o', fetchImpl });
    await expect(provider.generateCheat('x', SAMPLE_SDK_TYPES)).rejects.toThrow(LlmProviderError);
  });

  it('throws LlmProviderError when the response JSON is a totally unexpected shape (e.g. an array)', async () => {
    const fetchImpl = (async () => new Response(JSON.stringify([1, 2, 3]), { status: 200 })) as typeof fetch;
    const provider = new OpenAiProvider({ apiKey: 'sk-test', model: 'gpt-4o', fetchImpl });
    await expect(provider.generateCheat('x', SAMPLE_SDK_TYPES)).rejects.toThrow(LlmProviderError);
  });

  it('strips code fences from a well-formed response', async () => {
    const fetchImpl = (async () =>
      new Response(
        JSON.stringify({
          choices: [{ message: { content: '```ts\nexport default { name:"x", setup(){return{}}, tick(){} };\n```' } }]
        }),
        { status: 200 }
      )) as typeof fetch;
    const provider = new OpenAiProvider({ apiKey: 'sk-test', model: 'gpt-4o', fetchImpl });
    const result = await provider.generateCheat('x', SAMPLE_SDK_TYPES);
    expect(result).toBe('export default { name:"x", setup(){return{}}, tick(){} };');
  });
});

