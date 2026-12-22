import { z } from 'zod';
import type { AIProviderName } from './types';

/**
 * Per-provider input schema for the BYOK paste form.
 *
 * Polish-31.0.72 full-refactor: narrowed to only openai + replicate.
 * The historical BYOK-driven pipelines (HeyGen / MakeUGC / Hedra /
 * ElevenLabs / WaveSpeedAI / Arcads / Creatify) are gone; the VidLab
 * key is platform-level, not BYOK.
 */
const REPLICATE_KEY_PATTERN = /^r8_[A-Za-z0-9]{32,128}$/;
const OPENAI_KEY_PATTERN = /^sk-[A-Za-z0-9_-]{20,256}$/;

export const AiProviderKeyInputSchema = z
  .object({
    provider: z.enum(['replicate', 'openai']),
    apiKey: z.string().trim().min(1, 'Paste your API key.'),
  })
  .superRefine((value, ctx) => {
    let pattern: RegExp;
    let hint: string;
    switch (value.provider) {
      case 'replicate':
        pattern = REPLICATE_KEY_PATTERN;
        hint = 'Replicate keys start with r8_ followed by 32+ chars.';
        break;
      case 'openai':
        pattern = OPENAI_KEY_PATTERN;
        hint = 'OpenAI keys start with sk- followed by 20+ chars.';
        break;
    }
    if (!pattern.test(value.apiKey)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: hint,
        path: ['apiKey'],
      });
    }
  });

export type AiProviderKeyInput = z.infer<typeof AiProviderKeyInputSchema>;

/**
 * Outcome of a verifyKey() call on an AIProvider implementation.
 *
 * `method='api'` means we made a real HTTP call to the provider and got a
 * definitive 200/401. `method='format_only'` means we validated the
 * credential shape but couldn't reach a verify endpoint — real verification
 * is deferred to first generation.
 */
export type VerifyKeyResult =
  | { ok: true; method: 'api' | 'format_only'; statusCode?: number }
  | { ok: false; method: 'api' | 'format_only'; reason: string; statusCode?: number };

/** Canonical display info for each provider, used by the connect UI. */
export const AI_PROVIDER_META: Record<
  AIProviderName,
  {
    label: string;
    description: string;
    pricingUrl: string;
    apiDocsUrl: string;
    verificationMethod: 'api' | 'format_only';
  }
> = {
  replicate: {
    label: 'Replicate',
    description: 'Replicate inference — used by the auxiliary ffmpeg/lipsync helpers.',
    pricingUrl: 'https://replicate.com/pricing',
    apiDocsUrl: 'https://replicate.com/docs/reference/http',
    verificationMethod: 'api',
  },
  openai: {
    label: 'OpenAI',
    description:
      'Powers Static ad pipeline (gpt-image-2 reference-image edits) + Whisper transcription. NOTE: OpenAI requires API Organization Verification for Image API access — verify at platform.openai.com/settings/organization/general before your first Static ad generation.',
    pricingUrl: 'https://openai.com/api/pricing',
    apiDocsUrl: 'https://platform.openai.com/docs/api-reference',
    verificationMethod: 'api',
  },
};

/**
 * Polish-31.0.72: the connect page no longer surfaces user-facing
 * BYOK cards — VidLab is the single platform-level key for UGC, and
 * the Static-ad pipeline uses an operator-level OpenAI key. Kept as
 * an empty array so downstream iteration code keeps compiling.
 */
export const CONNECTABLE_AI_PROVIDERS: AIProviderName[] = [];
