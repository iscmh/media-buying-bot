import { sql } from 'drizzle-orm';
import { boolean, integer, numeric, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { campaignObjectiveEnum } from './enums';
import { users } from './users';

/**
 * One row per user. Created automatically on first login.
 *
 * Currency: USD only for MVP. TODO: add currency support when expanding
 * internationally — adds complexity around Meta API currency mismatch
 * detection and multi-currency reporting.
 */
export const userSettings = pgTable('user_settings', {
  userId: uuid('user_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),

  // Test cap per ad set on launch (USD).
  defaultTestCap: numeric('default_test_cap', { precision: 10, scale: 2 })
    .notNull()
    .default('20.00'),
  adSetsPerLaunch: integer('ad_sets_per_launch').notNull().default(5),
  dailyGenerationVolume: integer('daily_generation_volume').notNull().default(40),

  campaignObjective: campaignObjectiveEnum('campaign_objective').notNull().default('CBO'),

  // Kill thresholds.
  killThresholdCpc: numeric('kill_threshold_cpc', { precision: 8, scale: 4 })
    .notNull()
    .default('2.5000'),
  killThresholdCtr: numeric('kill_threshold_ctr', { precision: 5, scale: 2 })
    .notNull()
    .default('2.00'),
  gracePeriodMinutes: integer('grace_period_minutes').notNull().default(30),
  hour6CutoffEnabled: boolean('hour_6_cutoff_enabled').notNull().default(true),

  // Scale tiers (USD daily caps).
  scaleTier1Cap: numeric('scale_tier_1_cap', { precision: 10, scale: 2 })
    .notNull()
    .default('200.00'),
  scaleTier2Cap: numeric('scale_tier_2_cap', { precision: 10, scale: 2 })
    .notNull()
    .default('400.00'),
  manualApprovalThreshold: numeric('manual_approval_threshold', { precision: 10, scale: 2 })
    .notNull()
    .default('400.00'),

  // User-configured cap. Platform enforces stricter of (this, env ceiling).
  platformDailySpendCeiling: numeric('platform_daily_spend_ceiling', { precision: 10, scale: 2 })
    .notNull()
    .default('500.00'),

  // Phase 3a: per-day USD cap on AI generation costs (Gemini/Claude/Kie.ai/
  // HeyGen/Arcads). Server clamps to PLATFORM_HARD_AI_CEILING_USD (200).
  aiGenerationDailyCapUsd: numeric('ai_generation_daily_cap_usd', { precision: 10, scale: 2 })
    .notNull()
    .default('50.00'),

  // Polish-25.7 Commit 39: per-user override for the assumed dollar
  // value of one conversion. Used when Meta insights returns conversions
  // but no action_values (i.e. the Meta pixel isn't sending purchase
  // values yet). Default $20 matches the pre-Commit-39 hardcoded
  // ASSUMED_CONVERSION_VALUE_USD in @mbb/shared/safety.ts so no
  // behavioral change for users who don't touch this setting. See
  // migration 0040.
  assumedConversionValueUsd: numeric('assumed_conversion_value_usd', { precision: 10, scale: 2 })
    .notNull()
    .default('20.00'),

  // Phase 3b: timestamp of the user's first acknowledgment of the
  // "live generation will spend real money" dialog. NULL = first-time
  // confirmation still required. Set the moment they click Proceed.
  liveGenerationAcknowledgedAt: timestamp('live_generation_acknowledged_at', {
    withTimezone: true,
  }),

  // Phase 4a: Meta auto-launch defaults + per-day launch budget cap.
  // Server clamps to PLATFORM_HARD_LAUNCH_CEILING_USD (1000).
  launchAcknowledgedAt: timestamp('launch_acknowledged_at', { withTimezone: true }),
  dailyLaunchBudgetCapUsd: numeric('daily_launch_budget_cap_usd', { precision: 10, scale: 2 })
    .notNull()
    .default('50.00'),
  defaultAdDailyBudgetUsd: numeric('default_ad_daily_budget_usd', { precision: 10, scale: 2 })
    .notNull()
    .default('10.00'),
  defaultOptimizationGoal: text('default_optimization_goal').notNull().default('CONVERSIONS'),
  defaultPlacementType: text('default_placement_type').notNull().default('advantage_plus'),

  // Phase 4b: live (real Meta) launch gates + defaults.
  liveLaunchAcknowledgedAt: timestamp('live_launch_acknowledged_at', { withTimezone: true }),
  // Counter, not boolean — drives the $10 first-launch cap. Increments
  // by 1 per successful live launch SESSION (not per ad).
  liveLaunchCount: integer('live_launch_count').notNull().default(0),
  defaultPageId: text('default_page_id'),
  defaultTargetingCountries: text('default_targeting_countries')
    .array()
    .notNull()
    .default(sql`array['US']::text[]`),
  defaultAgeMin: integer('default_age_min').notNull().default(18),
  defaultAgeMax: integer('default_age_max').notNull().default(65),

  // Phase 5 — kill/scale thresholds + first-time ack flags + counters.
  killAcknowledgedAt: timestamp('kill_acknowledged_at', { withTimezone: true }),
  scaleAcknowledgedAt: timestamp('scale_acknowledged_at', { withTimezone: true }),
  killMaxCpcUsd: numeric('kill_max_cpc_usd', { precision: 10, scale: 2 }).notNull().default('5.00'),
  killNoConvSpendUsd: numeric('kill_no_conv_spend_usd', { precision: 10, scale: 2 })
    .notNull()
    .default('10.00'),
  killMinCtrPct: numeric('kill_min_ctr_pct', { precision: 5, scale: 2 }).notNull().default('0.50'),
  scaleMinRoas: numeric('scale_min_roas', { precision: 5, scale: 2 }).notNull().default('2.00'),
  scaleMinSpendUsd: numeric('scale_min_spend_usd', { precision: 10, scale: 2 })
    .notNull()
    .default('20.00'),
  scaleIncrementPct: numeric('scale_increment_pct', { precision: 5, scale: 2 })
    .notNull()
    .default('50.00'),
  scaleMaxDailyBudgetUsd: numeric('scale_max_daily_budget_usd', { precision: 10, scale: 2 })
    .notNull()
    .default('100.00'),
  pollingIntervalMinutes: integer('polling_interval_minutes').notNull().default(30),
  // Per-user counter feeding the first-5-scales +25% hardcoded cap.
  scaleSuccessCount: integer('scale_success_count').notNull().default(0),

  // Phase 6 — daily Telegram digest.
  dailySummaryEnabled: boolean('daily_summary_enabled').notNull().default(true),
  dailySummaryHourLocal: integer('daily_summary_hour_local').notNull().default(9),

  // Phase 7 — founding-member tier flag. Auto-set on signup for the
  // first FOUNDING_MEMBER_CAP users (see @mbb/shared/safety.ts).
  isFoundingMember: boolean('is_founding_member').notNull().default(false),

  // Polish-31.0.97: Meta App Review reviewer-account flag. Set by the
  // /admin/reviewer-account admin page when provisioning the Facebook
  // reviewer's account. Grants ONLY the billing-bypass (identical
  // behavior to is_founding_member in that respect). NOT an admin
  // grant — reviewer sees only their own data via standard RLS, and
  // every automation gate (launcher connectionId check, fail-closed
  // placement validation, FORCED_STATUS_PAUSED) still fires normally.
  isMetaReviewer: boolean('is_meta_reviewer').notNull().default(false),

  // Phase 3f — HeyGen Avatar Mode defaults. The UGC pipeline reads
  // default_heygen_avatar_id on every generation; if NULL, falls back
  // to HEYGEN_DEFAULT_AVATAR_ID env var; if both unset, throws a
  // helpful AvatarNotConfiguredError pointing the user at /settings.
  defaultHeygenAvatarId: text('default_heygen_avatar_id'),
  defaultHeygenVoiceId: text('default_heygen_voice_id'),

  // Polish-28.0.0 Commit 64: first-time acknowledgment of the HeyGen
  // Avatar IV likeness-rights TOS. The Polish-28 generation form
  // requires this checkbox before the first cloned-UGC dispatch so
  // the paper trail is stored per-user (HeyGen TOS assigns caller
  // liability for uploaded persona images). NULL = user has never
  // fired a Polish-28 job. Set to the acceptance timestamp on first
  // acknowledgment; downstream generations skip the modal.
  polish28RightsAcceptedAt: timestamp('polish28_rights_accepted_at', { withTimezone: true }),

  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});
