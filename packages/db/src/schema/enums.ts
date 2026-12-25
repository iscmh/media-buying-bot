import { pgEnum } from 'drizzle-orm/pg-core';

export const userRoleEnum = pgEnum('user_role', ['user', 'admin']);

export const connectionMethodEnum = pgEnum('connection_method', [
  'byok',
  'oauth',
  // Polish-31.0.83: FB Login for Business — config_id-driven OAuth.
  // Returns a non-expiring Business Integration System User (BISU) token.
  'fb_login_business',
  // Polish-31.0.83: operator pasted a System User token from Business
  // Manager → Users → System Users. Distinct from the OAuth paths so
  // audit log can filter by onboarding path.
  'manual_system_user_token',
  // Polish-31.0.83: legacy GraphAPI Explorer / personal USER token
  // paste. Kept as fallback; retained for existing rows.
  'manual_user_token',
  // Polish-31.0.88: config_id-driven USER-token OAuth, kept alongside
  // BISU for pre-App-Review testing. BISU in Development Mode only
  // grants public_profile regardless of the Business configuration —
  // that's a Meta-side limit. The USER config grants the full
  // ads_management/ads_read/business_management set and /me/adaccounts
  // works. Allowlist-gated and deliberately NOT the default; the flip
  // back to BISU is a one-line env change post-review.
  'fb_login_user_oauth',
]);

export const connectionStatusEnum = pgEnum('connection_status', [
  'pending',
  'active',
  'expired',
  'revoked',
  'error',
]);

// Polish-20 Commit 5: 'kling' + 'elevenlabs' + 'tavus' retained in
// the pg enum for stale historical rows (removing enum values
// requires a destructive migration). Application code no longer
// writes 'elevenlabs' after Commit 4's ElevenLabs deletion;
// 'kling' stays because Replicate BYOK keys are stored under it.
export const aiProviderEnum = pgEnum('ai_provider', [
  'arcads',
  'heygen',
  'creatify',
  'kling',
  'replicate',
  'tavus',
  'elevenlabs',
  // Polish-6: OpenAI key for Whisper transcription + Sora 2 generation.
  'openai',
  // Polish-21: Hedra Character 3 image-to-talking-avatar. Migration
  // 0032 adds the value on the DB side.
  'hedra',
  // Polish-23 Commit 1: WaveSpeedAI-hosted Higgsfield Soul
  // image-to-image endpoint. Migration 0034 adds the value on the
  // DB side. Reference-image seed for the new Polish-23 kie.ai
  // Veo 3.1 Lite pipeline.
  'wavespeed_ai',
  // Polish-25 Commit 1: MakeUGC pay-per-video UGC ad generator.
  // Migration 0036 adds the value on the DB side. Replaces the
  // Polish-24 HeyGen pivot after avatar-quality rejection.
  'makeugc',
]);

// Polish-4: tier label per provider. nullable on the connection row —
// providers without tiered APIs (Replicate, ElevenLabs) leave it null.
// HeyGen uses it to gate Premium avatars off free plans.
export const providerTierEnum = pgEnum('provider_tier', ['free', 'pro', 'premium']);

export const campaignObjectiveEnum = pgEnum('campaign_objective', ['CBO', 'ABO']);

// Phase 1 had ('video', 'text'); Phase 3a (migration 0008) added
// ('static', 'ugc') for the image-with-copy vs video split. New code
// should use static/ugc; legacy values stay valid for any old rows.
export const conceptContentTypeEnum = pgEnum('concept_content_type', [
  'video',
  'text',
  'static',
  'ugc',
]);

export const conceptStatusEnum = pgEnum('concept_status', [
  'pending_review',
  'approved',
  'rejected',
  'archived',
]);

export const generationJobStatusEnum = pgEnum('generation_job_status', [
  'queued',
  'processing',
  'completed',
  'failed',
  'cancelled',
]);

export const creativeStatusEnum = pgEnum('creative_status', [
  'pending',
  'ready',
  // Phase 3a: post-generation, awaiting operator review.
  'ready_for_review',
  // Phase 3a: operator approved, waiting for Phase 4 launch.
  'approved',
  'launched',
  // Phase 4a: launch attempt errored (caller has details on launched_ads.error_message).
  'launch_failed',
  'rejected',
  'archived',
  // Polish-16 Fix 2: generation itself failed before review.
  // Lets failed jobs write per-segment + composite rows with
  // diagnostic metadata (segment index, attempts, error code,
  // dialogue, reference frame URL) instead of being a black box.
  'failed',
]);

// Phase 3a (migration 0008): Gemini / Claude / Kie.ai BYOK keys live in
// tool_connections. Distinct from ai_provider_connections (UGC video gen
// — Arcads/HeyGen/Creatify). Spec puts Kie.ai here even though it's a
// video provider.
export const toolProviderEnum = pgEnum('tool_provider', ['gemini', 'claude', 'kie_ai']);

export const adStatusEnum = pgEnum('ad_status', [
  'pending',
  'launching',
  'active',
  'killed',
  'scaled',
  'completed',
  'rejected',
  'paused',
]);

export const aspectRatioEnum = pgEnum('aspect_ratio', ['9:16', '1:1', '4:5']);

export const pauseActorEnum = pgEnum('pause_actor', ['user', 'admin', 'auto']);

export const partnerStatusEnum = pgEnum('partner_status', ['active', 'inactive', 'pending']);

export const partnerReferralStatusEnum = pgEnum('partner_referral_status', [
  'referred',
  'signup_confirmed',
  'bm_provisioned',
  'churned',
]);

export const featureFlagScopeEnum = pgEnum('feature_flag_scope', ['global', 'user']);

// Phase 4a: per-row status of a launched_ads entry. 'dry_run' is the
// Phase-4a placeholder before BOT_DRY_RUN flips to false in Phase 4b.
export const launchedAdStatusEnum = pgEnum('launched_ad_status', [
  'dry_run',
  'active',
  'paused',
  'killed',
  'rejected_by_meta',
  'launch_failed',
  // Polish-5: terminal "no longer interesting" state. Set by migration
  // 0022 on rows that never got a meta_ad_id or that haven't been
  // polled in 24h+ AND are older than 14 days. Excluded from the
  // poll-ad-performance loop + /launched list.
  'archived',
  // Polish-31.0.96: the specific meta_connection the launcher used
  // for this ad has been revoked / deleted / deactivated. The poller
  // moves the row here instead of silently re-pointing at a different
  // connection (which could belong to a different ad account, skewing
  // insights). Added via migration 0051 as an ALTER TYPE ADD VALUE —
  // additive only.
  'polling_paused_awaiting_reconnect',
]);
