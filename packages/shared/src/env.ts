import { z } from 'zod';

/**
 * Centralized env validation. Each app/package imports the slice it needs.
 * Fail-fast at boot — a missing prod env var should crash the process, not
 * surface as a runtime null deref.
 */

const boolish = z
  .union([z.boolean(), z.string()])
  .transform((v) => (typeof v === 'boolean' ? v : v.toLowerCase() === 'true'));

export const SupabaseEnvSchema = z.object({
  NEXT_PUBLIC_SUPABASE_URL: z.string().url(),
  NEXT_PUBLIC_SUPABASE_ANON_KEY: z.string().min(1),
  SUPABASE_SERVICE_ROLE_KEY: z.string().min(1).optional(),
  DATABASE_URL: z.string().min(1).optional(),
  SUPABASE_VAULT_KEY_ID: z.string().min(1).default('mbb_master_key_v1'),
});

export const SafetyEnvSchema = z.object({
  BOT_DRY_RUN: boolish.default(true),
  PLATFORM_DAILY_SPEND_CEILING_USD: z.coerce.number().positive().default(500),
  META_RATE_LIMIT_INTERNAL_CAP_PCT: z.coerce.number().min(1).max(100).default(60),
  // Polish-31.0.97: default aligned with META_GRAPH_API_VERSION_DEFAULT
  // (v27.0). Prefer metaGraphApiVersion() from @mbb/shared/meta-config
  // in new code — this env schema is kept for backwards-compat with
  // deployments that already set META_API_VERSION explicitly.
  META_API_VERSION: z
    .string()
    .regex(/^v\d+\.\d+$/)
    .default('v27.0'),
});

export const TelegramEnvSchema = z.object({
  TELEGRAM_BOT_TOKEN: z.string().min(1),
  TELEGRAM_BOT_USERNAME: z.string().min(1),
  TELEGRAM_WEBHOOK_SECRET: z.string().min(16),
});

export const InngestEnvSchema = z.object({
  INNGEST_EVENT_KEY: z.string().min(1),
  INNGEST_SIGNING_KEY: z.string().min(1),
});

export const SentryEnvSchema = z.object({
  NEXT_PUBLIC_SENTRY_DSN: z.string().url().optional(),
  SENTRY_AUTH_TOKEN: z.string().optional(),
  SENTRY_ORG: z.string().optional(),
  SENTRY_PROJECT: z.string().optional(),
});

export const ResendEnvSchema = z.object({
  RESEND_API_KEY: z.string().min(1).optional(),
  RESEND_FROM_EMAIL: z.string().email().optional(),
});

/**
 * Phase 8: Whop billing integration. All optional at the schema level —
 * the app boots without them and falls back to "no subscription" gating.
 * Production must set every field; dev can leave them blank and the
 * webhook endpoint will reject every incoming probe with 401.
 */
export const WhopEnvSchema = z.object({
  WHOP_API_KEY: z.string().min(1).optional(),
  WHOP_WEBHOOK_SECRET: z.string().min(1).optional(),
  WHOP_PRODUCT_ID_MONTHLY: z.string().min(1).optional(),
  WHOP_PRODUCT_ID_ANNUAL: z.string().min(1).optional(),
  WHOP_PRODUCT_ID_LIFETIME: z.string().min(1).optional(),
  WHOP_ADDON_PRODUCT_ID_AD_ACCOUNT: z.string().min(1).optional(),
});

/**
 * Phase 3f/3g: HeyGen Avatar Mode pipeline. The default-avatar env var
 * is the platform-wide fallback used when smart matching fails AND the
 * user hasn't forced an avatar override in /settings. Phase 3g made
 * Claude-based ranking the default behavior; the previous
 * SMART_AVATAR_MATCH feature flag has been retired.
 */
export const HeygenEnvSchema = z.object({
  HEYGEN_DEFAULT_AVATAR_ID: z.string().min(1).optional(),
});

/** Parse a slice of process.env, throwing a helpful error on failure. */
export function parseEnv<T extends z.ZodTypeAny>(schema: T, source: NodeJS.ProcessEnv): z.infer<T> {
  const result = schema.safeParse(source);
  if (!result.success) {
    const issues = result.error.issues
      .map((i) => `  - ${i.path.join('.')}: ${i.message}`)
      .join('\n');
    throw new Error(`Invalid environment variables:\n${issues}`);
  }
  return result.data;
}
