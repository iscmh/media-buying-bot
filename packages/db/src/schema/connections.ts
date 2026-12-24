import { sql } from 'drizzle-orm';
import { boolean, integer, jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import {
  aiProviderEnum,
  connectionMethodEnum,
  connectionStatusEnum,
  providerTierEnum,
  toolProviderEnum,
} from './enums';
import { users } from './users';

/**
 * Polish-25.8 Commit 48: hoisted above telegramConnections so the
 * default-value expression can reference it.
 */
export interface TelegramNotificationPreferences {
  daily_summary_enabled: boolean;
  daily_summary_hour_local: number;
  weekly_rollup_enabled: boolean;
  kill_alerts_enabled: boolean;
  scale_alerts_enabled: boolean;
  rejection_alerts_enabled: boolean;
  threshold_breach_alerts_enabled: boolean;
  quiet_hours_enabled: boolean;
  quiet_hours_start_local: number;
  quiet_hours_end_local: number;
  summary_format: 'compact' | 'detailed' | 'verbose';
}

export const DEFAULT_TELEGRAM_PREFS: TelegramNotificationPreferences = {
  daily_summary_enabled: true,
  daily_summary_hour_local: 9,
  weekly_rollup_enabled: true,
  kill_alerts_enabled: true,
  scale_alerts_enabled: true,
  rejection_alerts_enabled: true,
  threshold_breach_alerts_enabled: true,
  quiet_hours_enabled: false,
  quiet_hours_start_local: 22,
  quiet_hours_end_local: 8,
  summary_format: 'compact',
};

/**
 * Meta Business Manager connection. One per user (we may relax this later).
 *
 * Tokens are stored encrypted via pgcrypto. The *_encrypted columns below
 * hold ciphertext. Plaintext NEVER leaves the decrypt helper in
 * @mbb/db/safety/encryption. See supabase/migrations/0002_vault.sql.
 */
export const metaConnections = pgTable('meta_connections', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),

  fbUserId: text('fb_user_id'),
  businessManagerId: text('business_manager_id'),
  // Array of ad account ids the user authorized for bot management.
  adAccountIds: text('ad_account_ids')
    .array()
    .notNull()
    .default(sql`'{}'::text[]`),

  // Encrypted via pgcrypto + Supabase Vault key.
  accessTokenEncrypted: text('access_token_encrypted'),
  refreshTokenEncrypted: text('refresh_token_encrypted'),
  tokenExpiresAt: timestamp('token_expires_at', { withTimezone: true }),

  connectionMethod: connectionMethodEnum('connection_method').notNull().default('byok'),
  status: connectionStatusEnum('status').notNull().default('pending'),

  lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
  lastVerifiedAt: timestamp('last_verified_at', { withTimezone: true }),

  // Polish-3.5: per-account currency + tz + min-budget override. Populated
  // by the OAuth flow from /act_<id>?fields=currency,timezone_name; the
  // launch path reads these to convert USD → account currency / minor
  // units before calling Meta.
  accountCurrency: text('account_currency'),
  accountTimezone: text('account_timezone'),
  minDailyBudgetMinor: integer('min_daily_budget_minor'),
  // Polish-31.0.85: page list captured at connect time. Shape now
  // {id, name, tasks[]} ONLY — page access tokens were previously
  // persisted in plaintext inside this jsonb, which is a credential-
  // at-rest leak. Fresh page tokens are fetched on demand via
  // getPageAccessToken() → /me/accounts.
  pages: jsonb('pages').$type<Array<{ id: string; name: string; tasks?: string[] }>>(),

  // Soft delete.
  deletedAt: timestamp('deleted_at', { withTimezone: true }),

  // Polish-31.0.83: FB Login for Business — BISU token bookkeeping.
  // client_business_id: the business the BISU token is scoped to.
  // system_user_id: the Meta system_user id (used by deauthorize webhook
  // lookup — Meta's payload carries the user id that revoked).
  // scopes_json: Polish-31.0.86 — now the full debug_token snapshot
  // {scopes, granular_scopes, token_type, app_id, debug_token_at}.
  // Pre-0.86 rows may still contain the legacy shape (string[] of
  // granted scopes); readers should accept both. See
  // apps/web/lib/meta/scopes-json.ts for the normalization helper.
  // ad_accounts_json: array of ad-account summaries from /me/adaccounts
  // with tasks[] so the UI can render ADVERTISE / ANALYZE badges.
  // revoked_at / revoke_reason: set by /api/meta/deauthorize,
  // /api/meta/disconnect, or auto-revoke on OAuthException.
  // last_valid_at: bumped by callMeta on every successful Graph call.
  clientBusinessId: text('client_business_id'),
  // Polish-31.0.88 identity-disambiguation NOTE.
  //
  // For a `fb_login_business` BISU row, `systemUserId` holds the
  // `debug_token.data.user_id` — which for BISU is a system user id.
  // For a `fb_login_user_oauth` USER row, that same debug_token field
  // is a human FB user id, and is written to `fbUserId`; `systemUserId`
  // is left null on USER rows (never populated with a human id).
  //
  // Readers that look up identity MUST consult:
  //   - `systemUserId` only when `connectionMethod === 'fb_login_business'`
  //   - `fbUserId` when `connectionMethod` is `fb_login_user_oauth` or
  //     one of the manual/BYOK variants
  //
  // A future additive migration can promote this to an explicit
  // `bisu_user_id` column + a NOT NULL `token_expires_at_authoritative`
  // mirror of the token lifetime — flagged in the Polish-31.0.88 report.
  systemUserId: text('system_user_id'),
  scopesJson: jsonb('scopes_json').$type<
    | string[]
    | {
        scopes: string[];
        granular_scopes?: Array<{ scope: string; target_ids: string[] }>;
        token_type?: string;
        app_id?: string;
        debug_token_at?: string;
      }
  >(),
  adAccountsJson: jsonb('ad_accounts_json').$type<
    Array<{
      id: string;
      name: string;
      account_status?: number;
      currency?: string;
      timezone_name?: string;
      business?: { id?: string; name?: string } | null;
      tasks?: string[];
    }>
  >(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  revokeReason: text('revoke_reason'),
  lastValidAt: timestamp('last_valid_at', { withTimezone: true }),

  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Polish-31.0.83: short-lived CSRF state storage for the
 * /api/meta/connect → /api/meta/callback round-trip. Entry is
 * inserted when a user clicks Connect, consumed (DELETEd) on
 * callback, and swept via meta_oauth_pending_states_cleanup() for
 * any entries older than 10 min that never completed.
 *
 * The same state is also mirrored into a __Host-prefixed cookie,
 * verified against this row in the callback — DB + cookie must both
 * match or the callback aborts. Row-first, cookie-also.
 */
export const metaOauthPendingStates = pgTable('meta_oauth_pending_states', {
  state: text('state').primaryKey(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  tenantId: uuid('tenant_id'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Polish-31.0.85: durable tracking for Meta data-deletion webhook
 * deliveries. Written by /api/meta/data-deletion before the Inngest
 * enqueue, so a failed send() leaves a row the retry cron can pick up;
 * read by /data-deletion-status to show the user the real state of
 * their request (received → enqueued → complete / identity_unresolved).
 */
export const metaDeletionRequests = pgTable('meta_deletion_requests', {
  confirmationCode: text('confirmation_code').primaryKey(),
  metaUserId: text('meta_user_id').notNull(),
  signedRequestHash: text('signed_request_hash').notNull(),
  receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
  enqueueStatus: text('enqueue_status').notNull().default('pending'),
  enqueueAttempts: integer('enqueue_attempts').notNull().default(0),
  lastAttemptAt: timestamp('last_attempt_at', { withTimezone: true }),
  completionStatus: text('completion_status'),
  completedAt: timestamp('completed_at', { withTimezone: true }),
  rowsDeletedJson: jsonb('rows_deleted_json'),
  notes: text('notes'),
});

export const telegramConnections = pgTable('telegram_connections', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),

  // Telegram chat id. Numeric in TG, stored as text for safety.
  tgChatId: text('tg_chat_id'),
  // One-time link code generated by web, redeemed by `/start <code>` in TG.
  linkCode: text('link_code').unique(),
  // Per-code expiry timestamp. Cleared on successful redemption. Distinct
  // from row-level created_at because we overwrite link_code on revisit.
  linkCodeGeneratedAt: timestamp('link_code_generated_at', { withTimezone: true }),
  linkedAt: timestamp('linked_at', { withTimezone: true }),

  status: connectionStatusEnum('status').notNull().default('pending'),

  metadata: jsonb('metadata').$type<{ tgUsername?: string }>(),

  // Polish-25.8 Commit 48: per-user notification preferences.
  notificationPreferences: jsonb('notification_preferences')
    .$type<TelegramNotificationPreferences>()
    .notNull()
    .default(DEFAULT_TELEGRAM_PREFS),

  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Polish-25.8 Commit 48: multi-turn bot conversation state.
 * State column: 'launch:pick_variant', 'launch:pick_budget',
 * 'settings:pick_field', etc. Cleared after 15 min TTL (enforced by
 * @mbb/db read helpers).
 */
export const telegramConversationState = pgTable('telegram_conversation_state', {
  userId: uuid('user_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  tgChatId: text('tg_chat_id').notNull(),
  state: text('state').notNull(),
  data: jsonb('data').$type<Record<string, unknown>>().notNull().default({}),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const aiProviderConnections = pgTable('ai_provider_connections', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),

  provider: aiProviderEnum('provider').notNull(),

  // Encrypted via pgcrypto + Supabase Vault key.
  apiKeyEncrypted: text('api_key_encrypted').notNull(),
  apiKeyVerifiedAt: timestamp('api_key_verified_at', { withTimezone: true }),

  status: connectionStatusEnum('status').notNull().default('pending'),
  lastUsedAt: timestamp('last_used_at', { withTimezone: true }),

  // Soft delete.
  deletedAt: timestamp('deleted_at', { withTimezone: true }),

  isPrimary: boolean('is_primary').notNull().default(false),

  // Polish-4: per-provider tier (HeyGen free/pro/premium). Null for
  // providers without tiered APIs (Replicate, ElevenLabs). Drives the
  // premium-avatar filter — don't try a Premium avatar on a free key
  // (it 403s).
  tier: providerTierEnum('tier'),
  // Polish-4: last time we re-verified the connection (re-fetched
  // avatars / refreshed tier). Distinct from apiKeyVerifiedAt, which
  // is set on the initial connect and not bumped after.
  lastVerifiedAt: timestamp('last_verified_at', { withTimezone: true }),
  // Polish-4: flex bag for provider-specific cached state (e.g.
  // { heygen: { avatar_count, premium_avatar_ids } }).
  metadata: jsonb('metadata')
    .notNull()
    .default(sql`'{}'::jsonb`),

  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Phase 3a (migration 0008). BYOK credentials for non-UGC tools — Gemini
 * Vision (concept analysis), Claude (copy + prompt refinement), Kie.ai
 * (Sora 2 video gen). Distinct from `ai_provider_connections` which holds
 * Arcads/HeyGen/Creatify UGC video credentials. Per spec, Kie.ai lives
 * here even though it's a video provider.
 *
 * Same encryption + audit pattern as the other connection tables. Soft-
 * delete via `deleted_at`; one active row per (user, provider) enforced
 * by a partial unique index in the migration.
 */
export const toolConnections = pgTable('tool_connections', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),

  provider: toolProviderEnum('provider').notNull(),

  apiKeyEncrypted: text('api_key_encrypted').notNull(),
  apiKeyVerifiedAt: timestamp('api_key_verified_at', { withTimezone: true }),

  status: text('status').notNull().default('pending'),
  lastUsedAt: timestamp('last_used_at', { withTimezone: true }),

  deletedAt: timestamp('deleted_at', { withTimezone: true }),

  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});
