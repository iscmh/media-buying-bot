import { integer, jsonb, numeric, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { concepts } from './concepts';
import { metaConnections } from './connections';
import { launchedAdStatusEnum } from './enums';
import { generatedCreatives, generationJobs } from './generation';
import { users } from './users';

/**
 * Phase 4a: one row per Meta ad we attempted to launch. Stores the Meta
 * IDs (or dry_run_<uuid> placeholders), the launch config snapshot, and
 * Phase-5 performance columns reserved for the future poller.
 *
 * `mode` is 'mock' while BOT_DRY_RUN=true and 'live' once Phase 4b
 * flips it; `status` starts at 'dry_run' / 'active' accordingly and
 * transitions through paused / killed / rejected_by_meta / launch_failed
 * over the ad's lifetime.
 */
export const launchedAds = pgTable('launched_ads', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  generatedCreativeId: uuid('generated_creative_id')
    .notNull()
    .references(() => generatedCreatives.id),
  generationJobId: uuid('generation_job_id').references(() => generationJobs.id, {
    onDelete: 'set null',
  }),
  conceptId: uuid('concept_id').references(() => concepts.id, { onDelete: 'set null' }),

  // Meta object IDs. dry_run_<uuid> placeholders while mode='mock'.
  metaCampaignId: text('meta_campaign_id'),
  metaAdSetId: text('meta_ad_set_id'),
  metaCreativeId: text('meta_creative_id'),
  metaAdId: text('meta_ad_id'),

  // Per-ad daily budget at launch time. Drives the daily launch cap math.
  dailyBudgetUsd: numeric('daily_budget_usd', { precision: 10, scale: 2 }).notNull(),
  optimizationGoal: text('optimization_goal').notNull(),
  placementType: text('placement_type').notNull(),

  status: launchedAdStatusEnum('status').notNull().default('dry_run'),
  // Polish-31.0.96: Meta tracks TWO statuses per campaign / ad set /
  // ad in Graph API v27.0:
  //   - configured_status (aka `status` in Meta responses) = what the
  //     advertiser set (ACTIVE, PAUSED, DELETED, ARCHIVED).
  //   - effective_status = what Meta's review + account state
  //     produces (ACTIVE, PAUSED, PENDING_REVIEW, DISAPPROVED,
  //     WITH_ISSUES, IN_PROCESS, CAMPAIGN_PAUSED, ADSET_PAUSED, ...).
  //
  // Pre-0.96 the single `status` column above stored 'active' after a
  // successful live launch even when Meta had the ad PAUSED +
  // DISAPPROVED, which was wrong on two counts. These nullable text
  // columns carry both signals verbatim from Meta so the UI + kill/
  // scale evaluator can render them accurately. Readers prefer the
  // new columns when non-null and fall back to `status` + the legacy
  // computed display for pre-0.96 rows. See migration 0051.
  configuredStatus: text('configured_status'),
  effectiveStatus: text('effective_status'),
  // Polish-31.0.96: the specific meta_connections row used at launch.
  // Polish-31.0.92 made the launcher pass an explicit connectionId
  // through Inngest; the poller now reads the SAME connection off this
  // row instead of re-resolving (which could land on a different row
  // in a BYOK + OAuth coexistence). NULL only for pre-0.96 rows — the
  // poller falls back to resolveActiveMetaConnectionId with an audit
  // event in that case.
  connectionId: uuid('connection_id').references(() => metaConnections.id, {
    onDelete: 'set null',
  }),
  // Mirror of generation_jobs.mode — 'mock' in 4a, 'live' once 4b flips
  // BOT_DRY_RUN to false.
  mode: text('mode').notNull().default('mock'),
  errorMessage: text('error_message'),
  // Polish-3.5: full Meta API response body on the creating call, success
  // or failure. Lets the UI surface error_user_msg / error_subcode
  // instead of the opaque "Invalid parameter" rollup we used to store.
  metaResponseRaw: jsonb('meta_response_raw').$type<Record<string, unknown>>(),

  launchedAt: timestamp('launched_at', { withTimezone: true }).notNull().defaultNow(),
  pausedAt: timestamp('paused_at', { withTimezone: true }),
  killedAt: timestamp('killed_at', { withTimezone: true }),

  // Phase 5 — filled by the poller.
  lastPolledAt: timestamp('last_polled_at', { withTimezone: true }),
  metaSpendUsd: numeric('meta_spend_usd', { precision: 10, scale: 2 }),
  metaImpressions: integer('meta_impressions'),
  metaClicks: integer('meta_clicks'),
  metaConversions: integer('meta_conversions'),
  // Polish-25.7 Commit 39: sum of Meta insights action_values in USD.
  // Zero (default) when Meta didn't return value data — dashboard +
  // /launched fall back to user_settings.assumed_conversion_value_usd
  // × meta_conversions for the ROAS calc. See migration 0040.
  conversionValueUsd: numeric('conversion_value_usd', { precision: 10, scale: 2 })
    .notNull()
    .default('0.00'),

  // Polish-5: stable current-snapshot surface populated by poll-ad-
  // performance on every tick. /launched + kill/scale evaluator read
  // from here. Separate from the meta_* columns above so the snapshot
  // semantics ("this is the latest poll result for `current_window_kind`")
  // don't drift.
  currentSpend: numeric('current_spend', { precision: 10, scale: 2 }),
  currentImpressions: integer('current_impressions'),
  currentClicks: integer('current_clicks'),
  currentCtr: numeric('current_ctr', { precision: 8, scale: 4 }),
  currentCpc: numeric('current_cpc', { precision: 10, scale: 4 }),
  currentConversions: integer('current_conversions'),
  currentFrequency: numeric('current_frequency', { precision: 8, scale: 4 }),
  currentWindowKind: text('current_window_kind').default('lifetime'),

  // Phase 5 — kill/scale tracking. The decision engine marks
  // *_recommended_* columns; the approval handler stamps *_confirmed_at
  // once the user taps Confirm in Telegram and the Meta call succeeds.
  killRecommendedAt: timestamp('kill_recommended_at', { withTimezone: true }),
  killRecommendedReason: text('kill_recommended_reason'),
  killConfirmedAt: timestamp('kill_confirmed_at', { withTimezone: true }),
  scaleRecommendedAt: timestamp('scale_recommended_at', { withTimezone: true }),
  scaleRecommendedToUsd: numeric('scale_recommended_to_usd', { precision: 10, scale: 2 }),
  scaleRecommendedReason: text('scale_recommended_reason'),
  scaleConfirmedAt: timestamp('scale_confirmed_at', { withTimezone: true }),
  // Per-ad scale counter. Drives "growing pains" UI ("scaled 3 times")
  // and is independent of user_settings.scale_success_count (per-user,
  // gates the first-5-scales +25% cap).
  scaleCount: integer('scale_count').notNull().default(0),
  lastScaledAt: timestamp('last_scaled_at', { withTimezone: true }),

  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});
