/**
 * Prompt -> cheat-script generation (§6.4, §9), server-side only.
 *
 * Reads `LLM_PROVIDER` (`openai`) from environment (see
 * `.env.example`) and picks the corresponding provider/key/model via
 * `llm/providers.ts`. Feeds `dist/flagged.d.ts` from `@flagged/sdk` (via
 * `llm/sdkTypes.ts`) as grounding context so the LLM can only reasonably
 * emit real functions; regardless of what comes back, `llm/allowlist.ts`
 * re-validates the output server-side before this route ever hands it to a
 * caller, since Worker sandbox hardening (Task #5) is defense in depth, not
 * a substitute for this gate (§6.4).
 *
 * This is the demo's critical path (§11): "give each judge one sentence
 * describing the cheat they want -> LLM writes it -> run it live." A
 * broken/rejected script here kills the demo on stage, so every failure
 * mode (missing key, provider outage, malformed output, allowlist
 * rejection) returns a clear, safe, actionable error rather than a 500.
 */

import { Router } from 'express';
import { asyncRoute, sendFailure, sendSuccess } from './httpErrors.js';
import { generateCheatSchema } from './schemas.js';
import { checkAllowlist, describeFirstViolation } from './llm/allowlist.js';
import { LlmConfigError, type LlmProvider, LlmProviderError, createProviderFromEnv } from './llm/providers.js';
import { loadFlaggedDts, SdkTypesLoadError } from './llm/sdkTypes.js';
import { logger } from './logger.js';

export interface GeneratedCheat {
  /** The validated cheat script source, ready to load into Monaco/the Worker sandbox. */
  readonly source: string;
  /** Which provider produced it (`openai`), surfaced for UI/debugging — never includes the key. */
  readonly provider: string;
}

/**
 * Generate a cheat script from a natural-language prompt and validate it
 * against the identifier allowlist before returning it. Throws
 * `LlmConfigError` / `LlmProviderError` / `SdkTypesLoadError` for
 * infrastructure failures, or resolves with `{ ok: false }` for the
 * expected "the model wrote something outside the allowlist" case — that
 * one is not exceptional, it is exactly what §6.4's gate exists to catch.
 */
export async function generateCheatFromPrompt(
  prompt: string,
  provider: LlmProvider
): Promise<{ ok: true; cheat: GeneratedCheat } | { ok: false; reason: string }> {
  const sdkTypes = loadFlaggedDts();
  const rawSource = await provider.generateCheat(prompt, sdkTypes);

  const allowlistResult = checkAllowlist(rawSource);
  if (!allowlistResult.ok) {
    logger.info('llm: generated script rejected by allowlist', {
      provider: provider.name,
      violationCount: allowlistResult.violations.length,
      firstViolation: allowlistResult.violations[0]
    });
    return { ok: false, reason: describeFirstViolation(allowlistResult.violations) };
  }

  return { ok: true, cheat: { source: rawSource, provider: provider.name } };
}

export function buildLlmRouter(providerFactory: () => LlmProvider = createProviderFromEnv): Router {
  const router = Router();

  router.post(
    '/llm/generate-cheat',
    asyncRoute(async (req, res) => {
      const parsed = generateCheatSchema.safeParse(req.body);
      if (!parsed.success) {
        sendFailure(res, 400, 'Invalid prompt.');
        return;
      }

      let provider: LlmProvider;
      try {
        provider = providerFactory();
      } catch (error) {
        if (error instanceof LlmConfigError) {
          // Config errors are safe to describe (they never contain the key
          // itself — only which env var is missing/invalid).
          logger.error('llm: provider configuration error', { detail: error.message });
          sendFailure(res, 503, 'LLM provider is not configured. Set LLM_PROVIDER and the matching API key.');
          return;
        }
        throw error;
      }

      let result: Awaited<ReturnType<typeof generateCheatFromPrompt>>;
      try {
        result = await generateCheatFromPrompt(parsed.data.prompt, provider);
      } catch (error) {
        if (error instanceof LlmProviderError) {
          logger.error('llm: provider call failed', { detail: error.message, provider: provider.name });
          sendFailure(res, 502, 'The LLM provider request failed. Try again.');
          return;
        }
        if (error instanceof SdkTypesLoadError) {
          logger.error('llm: sdk types unavailable', { detail: error.message });
          sendFailure(res, 500, 'Server is missing SDK type definitions required for cheat generation.');
          return;
        }
        throw error;
      }

      if (!result.ok) {
        // Not a server error — the request succeeded, the generated script
        // just failed the security gate. 422 (unprocessable) distinguishes
        // this from a malformed request (400) or an infra failure (5xx).
        sendFailure(res, 422, `Generated script was rejected: ${result.reason}`);
        return;
      }

      sendSuccess(res, result.cheat, 200);
    })
  );

  return router;
}
