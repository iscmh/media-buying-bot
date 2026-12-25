import { NonRetriableError } from 'inngest';
import { and, desc, eq, inArray, isNotNull } from 'drizzle-orm';
import {
  createAd,
  createAdCreative,
  createAdSet,
  createCampaign,
  deleteAdSet,
  effectiveLaunchMode,
  fetchMetaVideoThumbnail,
  getMetaObjectStatus,
  pollMetaVideoReady,
  uploadAdImage,
  uploadAdVideo,
  type CreativeMedia,
  type LaunchMode,
} from '@mbb/meta-api';
import {
  assertDailyLaunchBudgetCap,
  assertFirstLiveLaunchCap,
  decryptSecret,
  getDb,
  incrementLiveLaunchCount,
  logAuditEvent,
  resolveActiveMetaConnectionId,
  schema,
} from '@mbb/db';
import {
  PLATFORM_HARD_AD_DAILY_BUDGET_USD,
  type MetaOptimizationGoal,
  type MetaPlacementType,
} from '@mbb/shared';
import { inngest } from '../client';
import { logInngestFailure } from '../error-hook';
import { sendTelegramAlert } from '../telegram-notify';

/**
 * Polish-31.0.85 SECURITY NOTE (Issue 1): any Inngest runs persisted
 * BEFORE Polish-31.0.85 may contain plaintext access tokens inside
 * their step.run output history (step name 'load-context'). This file
 * no longer returns `accessToken` from any step.run — tokens are
 * fetched + decrypted INSIDE the step that uses them, kept in a local
 * variable, used, and dropped out of scope. Only non-sensitive
 * identifiers (connectionId, connectionMethod, meta object ids) leave
 * the step closure. Operator action: see the Polish-31.0.85 rotation
 * playbook for how to invalidate any BISU tokens that may be in
 * Inngest's historical event storage from pre-0.85 runs.
 *
 * Phase 4a → 4b: take approved generated_creatives for a generation_job
 * and push them to Meta as PAUSED ads. Mode precedence:
 *
 *   event.mode='mock'                      → always mock
 *   event.mode='live' + BOT_DRY_RUN=true   → still mock (env override wins)
 *   event.mode='live' + BOT_DRY_RUN=false  → real Meta calls
 *
 * The mode the user picked is recorded on launched_ads.mode for audit
 * even when env downgrades it — so an operator can see "I asked for
 * live but BOT_DRY_RUN was on" by inspecting the row.
 *
 * Pipeline per approved variant:
 *   campaign → ad_set → ad_creative → ad
 *
 * Concurrency 3, retries 1 (Inngest re-runs whole job on transient
 * failure; per-variant errors are isolated inside the step.run).
 *
 * Phase 4b hard safeguards (all enforced server-side):
 *   - Every Meta payload sets status='PAUSED' (in @mbb/meta-api).
 *   - First-ever live launch session capped at $10 total daily exposure
 *     (assertFirstLiveLaunchCap); counter increments on success.
 *   - 30s per-call timeout (in callMeta).
 *   - 4xx from Meta → launched_ads.status='rejected_by_meta'; 5xx →
 *     Inngest retry (one retry, then 'launch_failed').
 */

const CONCURRENCY = 3;

/**
 * Polish-31.0.87 (FIX 10): mirror apps/web/lib/meta/account-id.ts so
 * the launcher scope gate can compare granular_scopes target_ids
 * ('123' or 'act_123') against the stored ad_account_ids ('act_123')
 * on equal footing. Keep this inline — the launcher is the only
 * consumer in @mbb/jobs.
 */
function normalizeAdAccountId(id: string | number): string {
  const s = String(id).trim();
  if (s.startsWith('act_')) return s;
  if (/^\d+$/.test(s)) return `act_${s}`;
  throw new Error(`Invalid ad account ID shape: ${s}`);
}

/**
 * Polish-31.0.86: normalize the scopes_json jsonb on meta_connections
 * so the launcher scope guard can read a stable shape across both
 * legacy (string[]) and 0.86+ (debug_token snapshot) rows.
 */
function normalizeScopesJson(raw: unknown): {
  scopes: string[];
  granular_scopes: Array<{ scope: string; target_ids: string[] }>;
} {
  if (Array.isArray(raw)) {
    return {
      scopes: raw.filter((s): s is string => typeof s === 'string'),
      granular_scopes: [],
    };
  }
  if (raw && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    const scopes = Array.isArray(obj['scopes'])
      ? (obj['scopes'] as unknown[]).filter((s): s is string => typeof s === 'string')
      : [];
    const granularRaw = Array.isArray(obj['granular_scopes'])
      ? (obj['granular_scopes'] as unknown[])
      : [];
    const granular_scopes = granularRaw.flatMap((g) => {
      if (!g || typeof g !== 'object') return [];
      const entry = g as Record<string, unknown>;
      const scope = entry['scope'];
      const targets = entry['target_ids'];
      if (typeof scope !== 'string' || !Array.isArray(targets)) return [];
      return [
        {
          scope,
          target_ids: targets.filter((t): t is string => typeof t === 'string'),
        },
      ];
    });
    return { scopes, granular_scopes };
  }
  return { scopes: [], granular_scopes: [] };
}

/**
 * Polish-31.0.92: fail-closed verification against a resolved Meta
 * connection row at launch time. Called with the specific row id
 * from event.data.connectionId (primary path) or the legacy
 * resolver fallback (pre-31.0.92 queued events). Loads the row,
 * runs five gates IN ORDER, and either returns a verified
 * MetaConnection (shape as queried below) or throws NonRetriableError
 * with a clear reconnect-style message.
 *
 * Five gates:
 *   1. tenant — row.userId === event.userId
 *   2. active — status='active', deletedAt=null, revokedAt=null
 *   3. token — tokenExpiresAt > now + 1h (when set)
 *   4. ad account — targetAdAccountId is in row.adAccountIds
 *      (normalized both sides for act_ prefix mismatch)
 *   5. page — targetPageId is in row.pages (when provided)
 *
 * Exported for the behavioral test suite — the launcher itself
 * calls this inside the load-context step.run closure.
 */
export interface VerifyLaunchConnectionInput {
  /** The id resolved by the dispatching validator, or null for legacy events. */
  connectionId: string | null;
  /** The user the Inngest event was dispatched for. */
  userId: string;
  /** The ad account the launch targets, or null for mock mode. */
  targetAdAccountId: string | null;
  /** The Facebook Page the launch targets, or null when not provided. */
  targetPageId: string | null;
  /** Lets callers skip page / ad-account gates in mock mode. */
  effectiveMode: LaunchMode;
  /**
   * Opaque reference used only for audit event correlation. The
   * launcher passes event.data.generationJobId.
   */
  jobId?: string;
}

export interface VerifiedLaunchConnection {
  id: string;
  userId: string;
  connectionMethod: string | null;
  adAccountIds: string[] | null;
  accessTokenEncrypted: string | null;
  accountCurrency: string | null;
  minDailyBudgetMinor: number | null;
  scopesJson:
    | string[]
    | {
        scopes: string[];
        granular_scopes?: Array<{ scope: string; target_ids: string[] }>;
        token_type?: string;
        app_id?: string;
        debug_token_at?: string;
      }
    | null;
  tokenExpiresAt: Date | null;
  adAccountsJson: Array<{
    id: string;
    name: string;
    account_status?: number;
    currency?: string;
    timezone_name?: string;
    business?: { id?: string; name?: string } | null;
    tasks?: string[];
  }> | null;
  pages: Array<{ id: string; name: string; tasks?: string[] }> | null;
  status: string;
  deletedAt: Date | null;
  revokedAt: Date | null;
}

const CONNECTION_COLUMNS = {
  id: true,
  userId: true,
  adAccountIds: true,
  accessTokenEncrypted: true,
  connectionMethod: true,
  accountCurrency: true,
  minDailyBudgetMinor: true,
  scopesJson: true,
  tokenExpiresAt: true,
  adAccountsJson: true,
  pages: true,
  status: true,
  deletedAt: true,
  revokedAt: true,
} as const;

export async function loadAndVerifyLaunchConnection(
  input: VerifyLaunchConnectionInput,
): Promise<VerifiedLaunchConnection> {
  const db = getDb();

  // Primary vs legacy-fallback path.
  let connectionId = input.connectionId;
  let usedResolver = false;
  if (!connectionId) {
    await logAuditEvent({
      userId: input.userId,
      eventType: 'meta_launcher_legacy_event_no_connection_id',
      eventData: { job_id: input.jobId ?? null },
    });
    const fallback = await resolveActiveMetaConnectionId(input.userId);
    if (!fallback) {
      await logAuditEvent({
        userId: input.userId,
        eventType: 'meta_launcher_legacy_event_resolve_failed',
        eventData: { job_id: input.jobId ?? null },
      });
      throw new NonRetriableError(
        'No active Meta connection found for legacy launch event. Reconnect Meta in Settings → Connections → Meta.',
      );
    }
    connectionId = fallback.id;
    usedResolver = true;
  }

  const metaConn = (await db.query.metaConnections.findFirst({
    where: eq(schema.metaConnections.id, connectionId),
    columns: CONNECTION_COLUMNS,
  })) as VerifiedLaunchConnection | undefined;

  if (!metaConn) {
    throw new NonRetriableError(
      `Meta connection ${input.connectionId ?? '(resolved)'} not found at launch time. Reconnect Meta before launching.`,
    );
  }

  // Check 1: tenant isolation.
  if (metaConn.userId !== input.userId) {
    await logAuditEvent({
      userId: input.userId,
      eventType: 'meta_launcher_connection_tenant_mismatch',
      eventData: {
        expected_user_id: input.userId,
        actual_user_id: metaConn.userId,
        connection_id: metaConn.id,
        job_id: input.jobId ?? null,
        used_resolver: usedResolver,
      },
    });
    throw new NonRetriableError(
      'Meta connection does not belong to this user. Refusing to launch.',
    );
  }

  // Check 2: active (not revoked, not soft-deleted).
  if (metaConn.status !== 'active' || metaConn.deletedAt !== null || metaConn.revokedAt !== null) {
    const parts: string[] = [`is ${metaConn.status}`];
    if (metaConn.revokedAt) parts.push('(revoked)');
    if (metaConn.deletedAt) parts.push('(deleted)');
    throw new NonRetriableError(
      `Meta connection ${parts.join(' ')} — reconnect in Settings → Connections → Meta.`,
    );
  }

  if (input.effectiveMode !== 'live') return metaConn;

  // Check 3: token expiry.
  if (metaConn.tokenExpiresAt instanceof Date) {
    if (metaConn.tokenExpiresAt.getTime() - Date.now() <= 60 * 60 * 1000) {
      throw new NonRetriableError(
        `Ad launch blocked: Meta token expired or imminently expiring (expires within 1 hour). Reconnect at /settings/connections?tab=meta before launching. Expires at ${metaConn.tokenExpiresAt.toISOString()}.`,
      );
    }
  }

  // Check 4: ad account authorized.
  if (input.targetAdAccountId) {
    let normalizedAccount: string;
    try {
      normalizedAccount = normalizeAdAccountId(input.targetAdAccountId);
    } catch {
      throw new NonRetriableError(
        `Ad launch blocked: target ad account id has an unexpected shape: ${input.targetAdAccountId}`,
      );
    }
    const authorizedAccounts = (metaConn.adAccountIds ?? []).flatMap((id) => {
      try {
        return [normalizeAdAccountId(id)];
      } catch {
        return [];
      }
    });
    if (!authorizedAccounts.includes(normalizedAccount)) {
      throw new NonRetriableError(
        `Ad account ${input.targetAdAccountId} not authorized on this Meta connection. Re-pick the ad account in Settings → Connections → Meta.`,
      );
    }
  }

  // Check 5: Facebook Page authorized.
  if (input.targetPageId) {
    const pages = (metaConn.pages ?? []) as Array<{ id: string }>;
    const authorizedPages = pages.map((p) => p.id);
    if (!authorizedPages.includes(input.targetPageId)) {
      throw new NonRetriableError(
        `Facebook Page ${input.targetPageId} not authorized on this Meta connection. Pick a different Page or reconnect to refresh the Page list.`,
      );
    }
  }

  return metaConn;
}

/**
 * Polish-31.0.85 (Issue 1): fetch + decrypt a Meta access token for
 * use INSIDE a step.run closure. Never return the result out of the
 * closure. Returns an empty string for the mock path (callers already
 * no-op through callMeta when BOT_DRY_RUN=true).
 */
async function loadConnectionToken(
  connectionId: string | null,
): Promise<{ accessToken: string; connectionMethod: string | null } | null> {
  if (!connectionId) return { accessToken: '', connectionMethod: null };
  const db = getDb();
  const conn = await db.query.metaConnections.findFirst({
    where: eq(schema.metaConnections.id, connectionId),
    columns: {
      accessTokenEncrypted: true,
      connectionMethod: true,
      revokedAt: true,
      deletedAt: true,
    },
  });
  if (!conn || conn.revokedAt || conn.deletedAt) return null;
  if (!conn.accessTokenEncrypted)
    return { accessToken: '', connectionMethod: conn.connectionMethod };
  const accessToken = await decryptSecret(conn.accessTokenEncrypted);
  return { accessToken, connectionMethod: conn.connectionMethod };
}

export const metaAdLauncher = inngest.createFunction(
  {
    id: 'meta-ad-launcher',
    name: 'Meta ad launcher',
    retries: 1,
    // Polish-25.7 Commit 46: post-retry failures land in error_log.
    onFailure: logInngestFailure,
  },
  { event: 'meta/launch.requested' },
  async ({ event, step }) => {
    const { userId, generationJobId } = event.data;
    const callerMode: LaunchMode = event.data.mode ?? 'mock';
    const effective = effectiveLaunchMode(callerMode);
    const isEnvDowngrade = callerMode === 'live' && effective === 'mock';
    const startedAt = Date.now();

    // 1. Load context — job, settings, concept, meta connection.
    const ctx = await step.run('load-context', async () => {
      const db = getDb();
      const job = await db.query.generationJobs.findFirst({
        where: eq(schema.generationJobs.id, generationJobId),
        columns: { conceptIds: true, mode: true },
      });
      if (!job) return { ok: false as const, error: 'Generation job not found' };

      const settings = await db.query.userSettings.findFirst({
        where: eq(schema.userSettings.userId, userId),
        columns: {
          defaultAdDailyBudgetUsd: true,
          defaultOptimizationGoal: true,
          defaultPlacementType: true,
          defaultPageId: true,
          defaultTargetingCountries: true,
          defaultAgeMin: true,
          defaultAgeMax: true,
          liveLaunchCount: true,
        },
      });
      if (!settings) return { ok: false as const, error: 'User settings missing' };

      const conceptId = job.conceptIds?.[0];
      const concept = conceptId
        ? await db.query.concepts.findFirst({
            where: eq(schema.concepts.id, conceptId),
            // Polish-3.6: pull contentType so the launch path can route
            // UGC variants through the video creative pipeline instead
            // of the image one.
            columns: { id: true, offerUrl: true, nicheTag: true, contentType: true },
          })
        : null;

      // Polish-31.0.92: resolve the row to launch against. Primary
      // path is event.data.connectionId (set by the validator at
      // dispatch time); legacy queued events fall back to the shared
      // resolver with an audit entry. The helper runs gates 1-3+5
      // (tenant, active, expiry, page) BEFORE any Meta call. Gate 4
      // (ad account) runs inline below, once we've picked adAccountIds[0]
      // from the verified row — today's single-account UX drives the
      // target from the row, not from the event.
      const metaConn = await loadAndVerifyLaunchConnection({
        connectionId: event.data.connectionId ?? null,
        userId,
        targetAdAccountId: null,
        targetPageId: effective === 'live' ? (event.data.pageId ?? null) : null,
        effectiveMode: effective,
        jobId: generationJobId,
      });
      const adAccountId = metaConn.adAccountIds?.[0] ?? undefined;

      // Gate 4: ad account authorized. Mirrors the helper's inline
      // Check 4 but runs against the row-derived target id.
      if (effective === 'live' && adAccountId) {
        let normalizedAccount: string;
        try {
          normalizedAccount = normalizeAdAccountId(adAccountId);
        } catch {
          throw new NonRetriableError(
            `Ad launch blocked: stored ad account id has an unexpected shape: ${adAccountId}`,
          );
        }
        const authorizedAccounts = (metaConn.adAccountIds ?? []).flatMap((id) => {
          try {
            return [normalizeAdAccountId(id)];
          } catch {
            return [];
          }
        });
        if (!authorizedAccounts.includes(normalizedAccount)) {
          throw new NonRetriableError(
            `Ad account ${adAccountId} not authorized on this Meta connection. Re-pick the ad account in Settings → Connections → Meta.`,
          );
        }
      }

      // Polish-31.0.86 (FIX 5): scope guard for fb_login_business
      // connections. We never bypass permission validation — if the
      // stored scopes_json doesn't carry both ads_management and
      // business_management, or the target ad account isn't in the
      // ads_management granular target_ids, refuse the launch with a
      // NonRetriableError so the operator gets a clear reconnect
      // prompt instead of a silent Meta refusal.
      if (
        effective === 'live' &&
        metaConn?.connectionMethod === 'fb_login_business' &&
        adAccountId
      ) {
        const snapshot = normalizeScopesJson(metaConn.scopesJson);
        const required = ['ads_management', 'business_management'] as const;
        const missing = required.filter((s) => !snapshot.scopes.includes(s));
        if (missing.length > 0) {
          throw new NonRetriableError(
            `Ad launch blocked: required permissions not granted on this Meta connection. Reconnect and grant ads_management. Missing: ${missing.join(
              ', ',
            )}`,
          );
        }
        const adsManagementGranular = snapshot.granular_scopes.find(
          (g) => g.scope === 'ads_management',
        );
        // Polish-31.0.87 (FIX 10): Meta sometimes returns target_ids
        // as '123' and sometimes as 'act_123'; same for the
        // ad_account_ids column. Normalize both sides before the
        // membership check so the gate doesn't false-reject a
        // correctly-granted account.
        let normalizedAccount: string;
        try {
          normalizedAccount = normalizeAdAccountId(adAccountId);
        } catch {
          throw new NonRetriableError(
            `Ad launch blocked: stored ad account id has an unexpected shape: ${adAccountId}`,
          );
        }
        const normalizedTargets = adsManagementGranular
          ? adsManagementGranular.target_ids.flatMap((t) => {
              try {
                return [normalizeAdAccountId(t)];
              } catch {
                return [];
              }
            })
          : [];
        const accountGranted = normalizedTargets.includes(normalizedAccount);
        // If granular_scopes is empty we accept the launch — pre-0.86
        // rows never persisted granular shape, and Meta sometimes omits
        // it even on fresh BISU tokens. The scope-array check above is
        // the hard gate.
        if (adsManagementGranular && !accountGranted) {
          throw new NonRetriableError(
            `Ad launch blocked: required permissions not granted on this Meta connection. Reconnect and grant ads_management for ad account ${adAccountId}.`,
          );
        }
      }

      // Polish-31.0.88 (FIX 9): USER-OAuth scope gate. USER tokens
      // don't carry granular_scopes, so we validate (a) the flat
      // scopes array and (b) that the target account was BOTH
      // discovered (ad_accounts_json) AND explicitly selected
      // (ad_account_ids). Separate code path — do not reuse the
      // granular check from BISU.
      if (
        effective === 'live' &&
        metaConn?.connectionMethod === 'fb_login_user_oauth' &&
        adAccountId
      ) {
        const snapshot = normalizeScopesJson(metaConn.scopesJson);
        const required = ['ads_management', 'business_management'] as const;
        const missing = required.filter((s) => !snapshot.scopes.includes(s));
        if (missing.length > 0) {
          throw new NonRetriableError(
            `Ad launch blocked: required permissions not granted on this Meta USER connection. Reconnect and grant: ${missing.join(
              ', ',
            )}`,
          );
        }
        let normalizedAccount: string;
        try {
          normalizedAccount = normalizeAdAccountId(adAccountId);
        } catch {
          throw new NonRetriableError(
            `Ad launch blocked: stored ad account id has an unexpected shape: ${adAccountId}`,
          );
        }
        const discoveredIds = Array.isArray(metaConn.adAccountsJson)
          ? metaConn.adAccountsJson.flatMap((aa) => {
              if (!aa || typeof aa.id !== 'string') return [];
              try {
                return [normalizeAdAccountId(aa.id)];
              } catch {
                return [];
              }
            })
          : [];
        if (!discoveredIds.includes(normalizedAccount)) {
          throw new NonRetriableError(
            `Ad launch blocked: target ad account ${adAccountId} is not in the discovered set for this Meta USER connection. Reconnect to refresh the ad-account list.`,
          );
        }
        const authorizedIds = (metaConn.adAccountIds ?? []).flatMap((id) => {
          try {
            return [normalizeAdAccountId(id)];
          } catch {
            return [];
          }
        });
        if (!authorizedIds.includes(normalizedAccount)) {
          throw new NonRetriableError(
            `Ad launch blocked: target ad account ${adAccountId} is not in the explicitly authorized set for this Meta USER connection. Pick it in Settings → Connections → Meta.`,
          );
        }
      }

      // Polish-31.0.85 (Issue 1): we no longer return the decrypted
      // access token from this step. Validate presence here (so live
      // mode fails loud when the token is missing / unrecoverable),
      // then let subsequent steps re-fetch + re-decrypt.
      let hasValidToken = false;
      let effectiveAdAccountId = adAccountId;
      if (effective === 'live') {
        if (!adAccountId) {
          // Polish-31.0.83: if there's no active connection, check
          // whether the last one was auto-revoked by callMeta on an
          // OAuthException and, if so, send a one-time Telegram
          // nudge so the operator knows to reconnect.
          const lastRevoked = await db.query.metaConnections.findFirst({
            where: and(
              eq(schema.metaConnections.userId, userId),
              eq(schema.metaConnections.revokeReason, 'invalid_token'),
            ),
            columns: { id: true },
          });
          if (lastRevoked) {
            await inngest.send({
              name: 'telegram/notify.requested',
              data: {
                userId,
                message:
                  'Your Meta connection needs to be re-authorized. Reconnect in Ads Bot → Settings → Connections → Meta.',
              },
            });
          }
          return { ok: false as const, error: 'No active Meta connection / ad account' };
        }
        if (!metaConn?.accessTokenEncrypted) {
          return { ok: false as const, error: 'Meta access token not stored — reconnect Meta.' };
        }
        // Prove the stored ciphertext decrypts — don't propagate the
        // plaintext out of this closure. Subsequent steps re-decrypt
        // the same row.
        try {
          await decryptSecret(metaConn.accessTokenEncrypted);
          hasValidToken = true;
        } catch (err) {
          return {
            ok: false as const,
            error: `Failed to decrypt Meta access token: ${err instanceof Error ? err.message : String(err)}`,
          };
        }
      } else {
        effectiveAdAccountId = effectiveAdAccountId ?? 'act_dry_run_placeholder';
      }
      if (!effectiveAdAccountId) {
        return { ok: false as const, error: 'No ad account available' };
      }

      // Per-ad daily budget — event-supplied override takes precedence
      // over user defaults, both clamped to the platform ceiling.
      const eventBudget = event.data.perAdBudgetUsd;
      const rawBudget = eventBudget ?? Number(settings.defaultAdDailyBudgetUsd);
      const dailyBudgetUsd = Math.min(rawBudget, PLATFORM_HARD_AD_DAILY_BUDGET_USD);

      // pageId: event override > settings default > placeholder.
      const pageId =
        event.data.pageId ??
        settings.defaultPageId ??
        (effective === 'live' ? null : 'dry_run_page_id');
      if (effective === 'live' && !pageId) {
        return {
          ok: false as const,
          error: 'No Meta Page selected. Pick one in the launch dialog or in Settings.',
        };
      }

      return {
        ok: true as const,
        conceptId: concept?.id ?? null,
        // Polish-3.6: drives image-vs-video routing in the per-variant
        // creative builder below.
        conceptContentType: (concept?.contentType ?? 'static') as 'static' | 'ugc' | string,
        offerUrl: event.data.offerUrl ?? concept?.offerUrl ?? 'https://example.com',
        nicheTag: concept?.nicheTag ?? null,
        adAccountId: effectiveAdAccountId,
        // Polish-31.0.85 (Issue 1): NON-SENSITIVE identifier only. The
        // decrypted token no longer leaves the step closure.
        connectionId: (metaConn?.id ?? null) as string | null,
        hasValidToken,
        // Polish-31.0.84: carry connection_method down to every Meta
        // helper so callMeta can decide whether to send appsecret_proof.
        connectionMethod: (metaConn?.connectionMethod ?? null) as string | null,
        dailyBudgetUsd,
        optimizationGoal: (event.data.optimizationGoal ??
          settings.defaultOptimizationGoal) as MetaOptimizationGoal,
        placementType: (event.data.placementType ??
          settings.defaultPlacementType) as MetaPlacementType,
        pageId: pageId ?? 'dry_run_page_id',
        targetingCountries: event.data.targetingCountries ?? settings.defaultTargetingCountries,
        ageMin: event.data.ageMin ?? settings.defaultAgeMin,
        ageMax: event.data.ageMax ?? settings.defaultAgeMax,
        // Polish-3.5: pass currency + per-account min into createAdSet so
        // the daily_budget field reaches Meta in the right currency +
        // minor units.
        accountCurrency: metaConn?.accountCurrency ?? null,
        minDailyBudgetMinor: metaConn?.minDailyBudgetMinor ?? null,
        liveLaunchCount: settings.liveLaunchCount,
        // Polish-28.4.0 Commit 98: full launch config forwarded from
        // the launch UI. All optional — unset fields fall through to
        // the pre-98 defaults inside the Meta API layer.
        campaignName: event.data.campaignName,
        campaignObjective: event.data.campaignObjective,
        specialAdCategories: event.data.specialAdCategories,
        budgetOptimizationEnabled: event.data.budgetOptimizationEnabled,
        campaignDailyBudgetUsd: event.data.campaignDailyBudgetUsd,
        billingEvent: event.data.billingEvent,
        bidStrategy: event.data.bidStrategy,
        bidAmountUsd: event.data.bidAmountUsd,
        startTime: event.data.startTime,
        endTime: event.data.endTime,
        locales: event.data.locales,
        includedCustomAudienceIds: event.data.includedCustomAudienceIds,
        excludedCustomAudienceIds: event.data.excludedCustomAudienceIds,
        publisherPlatforms: event.data.publisherPlatforms,
        facebookPositions: event.data.facebookPositions,
        instagramPositions: event.data.instagramPositions,
        audienceNetworkPositions: event.data.audienceNetworkPositions,
        messengerPositions: event.data.messengerPositions,
        pixelId: event.data.pixelId,
        customEventType: event.data.customEventType,
        callToActionType: event.data.callToActionType,
        advantageAudienceEnabled: event.data.advantageAudienceEnabled,
      };
    });

    if (!ctx.ok) {
      await markJobFailed(userId, generationJobId, ctx.error);
      return { ok: false, reason: ctx.error };
    }

    // 2. Fetch approved variants.
    const approved = await step.run('fetch-approved-variants', async () => {
      const db = getDb();
      return db.query.generatedCreatives.findMany({
        where: and(
          eq(schema.generatedCreatives.generationJobId, generationJobId),
          eq(schema.generatedCreatives.userId, userId),
          eq(schema.generatedCreatives.status, 'approved'),
        ),
        columns: {
          id: true,
          fileUrl: true,
          headline: true,
          primaryText: true,
          description: true,
          aspectRatio: true,
        },
      });
    });

    if (approved.length === 0) {
      await logAuditEvent({
        userId,
        eventType: 'ad_launch_no_approved_variants',
        eventData: { generation_job_id: generationJobId },
      });
      return { ok: true, launched: 0, failed: 0, reason: 'no approved variants' };
    }

    // Polish-28.4.7 Commit 105: total-spend calc respects CBO. In CBO
    // mode Meta redistributes a SINGLE campaign daily budget across all
    // ad sets, so total exposure = campaignDailyBudgetUsd. In ABO mode
    // each ad set carries its own daily_budget, so total = N × per-ad.
    // The pre-105 calc always used N × per-ad, which meant a $10 CBO
    // launch was rejected at the first-live-launch $10 cap because the
    // worker computed $10 × 4 = $40.
    const plannedBudget = ctx.budgetOptimizationEnabled
      ? (ctx.campaignDailyBudgetUsd ?? 0)
      : approved.length * ctx.dailyBudgetUsd;

    // 3a. Phase-4b first-launch cap (only fires for true-live first session).
    if (effective === 'live') {
      const firstCap = await step.run('check-first-live-launch-cap', async () =>
        assertFirstLiveLaunchCap(userId, plannedBudget),
      );
      if (!firstCap.allowed) {
        await markJobFailed(userId, generationJobId, firstCap.reason);
        return { ok: false, reason: firstCap.reason };
      }
    }

    // 3b. Regular daily-launch-cap (TZ-aware).
    const cap = await step.run('check-launch-cap', async () =>
      assertDailyLaunchBudgetCap(userId, plannedBudget),
    );
    if (!cap.allowed) {
      await markJobFailed(userId, generationJobId, cap.reason);
      return { ok: false, reason: cap.reason };
    }

    // Polish-28.4.7 Commit 105: hoist campaign creation OUT of the per-
    // variant loop so all approved variants share ONE campaign. Media
    // buyers expect 1 campaign + N ad sets, not N campaigns × 1 ad set
    // each. Pre-105 fired N create-campaign calls; the operator saw four
    // separate campaigns in Ads Manager for a 4-variant job. Sharing the
    // campaign is also what makes CBO meaningful — Meta redistributes
    // the campaign budget across children. Multi-campaign CBO wouldn't
    // share at all.
    const sharedObjective =
      ctx.campaignObjective ??
      (ctx.optimizationGoal.startsWith('OUTCOME_') ? ctx.optimizationGoal : 'OUTCOME_TRAFFIC');
    const sharedCampaignName =
      ctx.campaignName ?? `MBB ${ctx.nicheTag ?? 'concept'} — job ${shortId(generationJobId)}`;
    // Polish-31.0.85 (Issue 1): decrypt INSIDE the step so the token
    // never becomes part of this step's persisted output. The step's
    // return value is only the MetaCreateResult — Meta object id,
    // error message, flags. No secrets.
    //
    // Polish-31.0.93: DB-level idempotency guard. Inngest's step.run
    // cache memoizes within a single function invocation, so an
    // ad-set failure that triggers an Inngest retry replays this
    // step from cache and never re-calls Meta. The DB check here
    // closes the across-invocation gap: if a prior invocation (same
    // generationJobId, different event id) already created a real
    // Meta campaign — because the launcher was dispatched twice, or
    // because create-shared-campaign itself threw AFTER Meta
    // accepted the call but before the step return (e.g. connection
    // reset reading the HTTP response) — reuse that campaign id
    // instead of creating a sibling duplicate. Scoped to live mode:
    // dry_run_* ids are never reused since each mock invocation
    // should get its own placeholder.
    const sharedCampaign = await step.run('create-shared-campaign', async () => {
      if (effective === 'live') {
        const db = getDb();
        const prior = await db.query.launchedAds.findFirst({
          where: and(
            eq(schema.launchedAds.generationJobId, generationJobId),
            eq(schema.launchedAds.userId, userId),
            isNotNull(schema.launchedAds.metaCampaignId),
          ),
          columns: { metaCampaignId: true },
          orderBy: [desc(schema.launchedAds.createdAt)],
        });
        if (prior?.metaCampaignId && !prior.metaCampaignId.startsWith('dry_run_')) {
          await logAuditEvent({
            userId,
            eventType: 'meta_launcher_reused_campaign',
            eventData: {
              generation_job_id: generationJobId,
              meta_campaign_id: prior.metaCampaignId,
            },
          });
          return {
            ok: true,
            id: prior.metaCampaignId,
            idKey: 'campaign_id' as const,
            dryRun: false,
            callerMode,
          };
        }
      }
      const creds = await loadConnectionToken(ctx.connectionId);
      if (!creds) {
        return {
          ok: false,
          id: '',
          idKey: 'campaign_id' as const,
          dryRun: false,
          callerMode,
          errorMessage: 'Meta connection revoked before campaign create.',
        };
      }
      return createCampaign({
        userId,
        accessToken: creds.accessToken,
        connectionMethod: creds.connectionMethod,
        adAccountId: ctx.adAccountId,
        name: sharedCampaignName,
        objective: sharedObjective,
        mode: callerMode,
        generationJobId,
        specialAdCategories: ctx.specialAdCategories as never,
        budgetOptimizationEnabled: ctx.budgetOptimizationEnabled,
        campaignDailyBudgetUsd: ctx.campaignDailyBudgetUsd,
        accountCurrency: ctx.accountCurrency ?? undefined,
        minDailyBudgetMinor: ctx.minDailyBudgetMinor ?? undefined,
      });
    });
    if (!sharedCampaign.ok) {
      await markJobFailed(
        userId,
        generationJobId,
        sharedCampaign.errorMessage ?? 'createCampaign failed (shared)',
      );
      return { ok: false, reason: sharedCampaign.errorMessage ?? 'createCampaign failed' };
    }

    // 4. Per-variant launch pipeline.
    const outcomes: Array<{
      variantId: string;
      ok: boolean;
      rejectedByMeta?: boolean;
      campaignId?: string;
      adSetId?: string;
      creativeId?: string;
      adId?: string;
      error?: string;
    }> = [];

    for (let batchStart = 0; batchStart < approved.length; batchStart += CONCURRENCY) {
      const batch = approved.slice(batchStart, batchStart + CONCURRENCY);
      const batchResults = await Promise.all(
        batch.map(async (variant, idxInBatch) => {
          const variantIndex = batchStart + idxInBatch;
          const baseName = `MBB ${ctx.nicheTag ?? 'concept'} v${variantIndex} ${shortId(variant.id)}`;

          return step.run(`launch-${variant.id}`, async () => {
            // Polish-28.4.7 Commit 105: campaign is shared across all
            // variants in this job (see sharedCampaign create above).
            // Per-variant orphan cleanup now only tracks the ad set —
            // the shared campaign is intentionally kept even if this
            // variant's ad set / creative / ad fails, because sibling
            // variants may still succeeded under the same campaign.
            //
            // Polish-31.0.85 (Issue 1): decrypt once INSIDE this
            // closure; the local `creds` binding never crosses a
            // step.run boundary, so the plaintext token cannot land
            // in Inngest's step output history.
            //
            // Polish-31.0.93: DB-level idempotency. If this variant
            // already launched successfully under this generationJob
            // (status='active', has non-dry_run metaAdId), short-
            // circuit without touching Meta. Partially-created rows
            // (ad set only, no ad) are NOT reused — the retried launch
            // creates a fresh ad set to avoid inheriting the broken
            // one. The shared-campaign check above handles
            // campaign-level dedup.
            if (effective === 'live') {
              const db = getDb();
              const priorLaunch = await db.query.launchedAds.findFirst({
                where: and(
                  eq(schema.launchedAds.generatedCreativeId, variant.id),
                  eq(schema.launchedAds.userId, userId),
                  eq(schema.launchedAds.status, 'active'),
                  isNotNull(schema.launchedAds.metaAdId),
                ),
                columns: {
                  metaCampaignId: true,
                  metaAdSetId: true,
                  metaCreativeId: true,
                  metaAdId: true,
                },
              });
              if (
                priorLaunch?.metaAdId &&
                priorLaunch.metaAdSetId &&
                priorLaunch.metaCreativeId &&
                priorLaunch.metaCampaignId &&
                !priorLaunch.metaAdId.startsWith('dry_run_')
              ) {
                await logAuditEvent({
                  userId,
                  eventType: 'meta_launcher_reused_variant',
                  eventData: {
                    variant_id: variant.id,
                    generation_job_id: generationJobId,
                    meta_campaign_id: priorLaunch.metaCampaignId,
                    meta_ad_set_id: priorLaunch.metaAdSetId,
                    meta_creative_id: priorLaunch.metaCreativeId,
                    meta_ad_id: priorLaunch.metaAdId,
                  },
                });
                return {
                  variantId: variant.id,
                  ok: true as const,
                  campaignId: priorLaunch.metaCampaignId,
                  adSetId: priorLaunch.metaAdSetId,
                  creativeId: priorLaunch.metaCreativeId,
                  adId: priorLaunch.metaAdId,
                };
              }
            }
            const creds = await loadConnectionToken(ctx.connectionId);
            if (!creds) {
              return {
                variantId: variant.id,
                ok: false as const,
                error: 'Meta connection revoked before launch.',
              };
            }
            let createdAdSetId: string | null = null;
            const campaign = sharedCampaign;
            try {
              const adSet = await createAdSet({
                userId,
                accessToken: creds.accessToken,
                connectionMethod: creds.connectionMethod,
                adAccountId: ctx.adAccountId,
                campaignId: campaign.id,
                name: `${baseName} — ad set`,
                dailyBudgetUsd: ctx.dailyBudgetUsd,
                optimizationGoal: ctx.optimizationGoal,
                placementType: ctx.placementType,
                targetingCountries: ctx.targetingCountries,
                ageMin: ctx.ageMin,
                ageMax: ctx.ageMax,
                accountCurrency: ctx.accountCurrency ?? undefined,
                minDailyBudgetMinor: ctx.minDailyBudgetMinor ?? undefined,
                mode: callerMode,
                generationJobId,
                // Polish-28.4.0 Commit 98: full launch config pass-through.
                cboEnabled: ctx.budgetOptimizationEnabled,
                bidStrategy: ctx.bidStrategy as never,
                bidAmountUsd: ctx.bidAmountUsd,
                billingEvent: ctx.billingEvent as never,
                startTime: ctx.startTime,
                endTime: ctx.endTime,
                locales: ctx.locales,
                includedCustomAudienceIds: ctx.includedCustomAudienceIds,
                excludedCustomAudienceIds: ctx.excludedCustomAudienceIds,
                publisherPlatforms: ctx.publisherPlatforms as never,
                facebookPositions: ctx.facebookPositions,
                instagramPositions: ctx.instagramPositions,
                audienceNetworkPositions: ctx.audienceNetworkPositions,
                messengerPositions: ctx.messengerPositions,
                pixelId: ctx.pixelId,
                customEventType: ctx.customEventType,
                advantageAudienceEnabled: ctx.advantageAudienceEnabled,
              });
              if (!adSet.ok) {
                throw new MetaCreateError(
                  adSet.errorMessage ?? 'createAdSet failed',
                  adSet.metaErrorCode,
                  adSet.rawResponse,
                );
              }
              createdAdSetId = adSet.id;

              // Polish-3.6: branch by media kind. UGC variants are
              // HeyGen video URLs (.mp4 or similar); static variants are
              // Supabase-hosted PNG/JPEG. Meta has separate upload paths
              // (/adimages vs /advideos) and different creative shapes.
              const media = inferMediaKind(variant.fileUrl, ctx.conceptContentType);
              if (media === 'unsupported') {
                throw new MetaCreateError(
                  `Unsupported variant content type for ${variant.fileUrl}. Supported: jpg, png, webp, mp4, mov, webm.`,
                );
              }

              let creativeMedia: CreativeMedia;
              if (media === 'image') {
                // Phase 4b hotfix #2: pre-upload to /adimages, reference
                // the returned hash on link_data.image_hash.
                const imageUpload = await uploadAdImage({
                  userId,
                  accessToken: creds.accessToken,
                  connectionMethod: creds.connectionMethod,
                  adAccountId: ctx.adAccountId,
                  imageUrl: variant.fileUrl,
                  mode: callerMode,
                  generationJobId,
                });
                if (!imageUpload.ok) {
                  throw new MetaCreateError(
                    imageUpload.errorMessage ?? 'uploadAdImage failed',
                    imageUpload.metaErrorCode,
                  );
                }
                creativeMedia = { kind: 'image', imageHash: imageUpload.imageHash };
              } else {
                // Polish-3.6 video path: upload → poll for ready → fetch
                // thumbnail → build a video_data creative.
                // Polish-3.7: per-variant progress beacons removed —
                // sendProgress nested step.sendEvent inside step.run
                // which Inngest rejects (NESTING_STEPS), causing the
                // function to fail silently. The batch-summary message
                // at the end of the launcher already covers the user.
                const videoUpload = await uploadAdVideo({
                  userId,
                  accessToken: creds.accessToken,
                  connectionMethod: creds.connectionMethod,
                  adAccountId: ctx.adAccountId,
                  videoUrl: variant.fileUrl,
                  mode: callerMode,
                  generationJobId,
                });
                if (!videoUpload.ok) {
                  throw new MetaCreateError(
                    videoUpload.errorMessage ?? 'uploadAdVideo failed',
                    videoUpload.metaErrorCode,
                  );
                }

                // Mock mode short-circuits poll + thumbnail — both would
                // hit Meta. Build a dry-run media with a placeholder
                // thumbnail URL.
                if (callerMode === 'mock' || videoUpload.dryRun) {
                  creativeMedia = {
                    kind: 'video',
                    videoId: videoUpload.videoId,
                    thumbnailUrl: 'https://placehold.co/720x1280/png?text=dry+run',
                  };
                } else {
                  const ready = await pollMetaVideoReady({
                    userId,
                    accessToken: creds.accessToken,
                    connectionMethod: creds.connectionMethod,
                    videoId: videoUpload.videoId,
                  });
                  if (!ready.ok) {
                    throw new MetaCreateError(
                      ready.errorMessage ?? 'Video did not finish processing',
                    );
                  }
                  const thumb = await fetchMetaVideoThumbnail({
                    userId,
                    accessToken: creds.accessToken,
                    connectionMethod: creds.connectionMethod,
                    videoId: videoUpload.videoId,
                  });
                  if (!thumb.ok || !thumb.thumbnailUrl) {
                    throw new MetaCreateError(
                      thumb.errorMessage ?? 'Could not fetch Meta video thumbnail',
                    );
                  }
                  creativeMedia = {
                    kind: 'video',
                    videoId: videoUpload.videoId,
                    thumbnailUrl: thumb.thumbnailUrl,
                  };
                }
              }

              const creative = await createAdCreative({
                userId,
                accessToken: creds.accessToken,
                connectionMethod: creds.connectionMethod,
                adAccountId: ctx.adAccountId,
                name: `${baseName} — creative`,
                media: creativeMedia,
                headline: variant.headline ?? '(no headline)',
                primaryText: variant.primaryText ?? '(no body)',
                description: variant.description,
                destinationUrl: ctx.offerUrl,
                pageId: ctx.pageId,
                mode: callerMode,
                generationJobId,
                callToActionType: ctx.callToActionType as never,
              });
              if (!creative.ok) {
                throw new MetaCreateError(
                  creative.errorMessage ?? 'createAdCreative failed',
                  creative.metaErrorCode,
                  creative.rawResponse,
                );
              }

              const ad = await createAd({
                userId,
                accessToken: creds.accessToken,
                connectionMethod: creds.connectionMethod,
                adAccountId: ctx.adAccountId,
                adSetId: adSet.id,
                creativeId: creative.id,
                name: baseName,
                mode: callerMode,
                generationJobId,
              });
              if (!ad.ok) {
                throw new MetaCreateError(
                  ad.errorMessage ?? 'createAd failed',
                  ad.metaErrorCode,
                  ad.rawResponse,
                );
              }

              // Polish-31.0.96: fetch effective_status immediately
              // after the ad is created. FORCED_STATUS_PAUSED means
              // configured_status is ALWAYS 'PAUSED' right after
              // create (we told Meta so); effective_status is
              // typically 'PENDING_REVIEW' until Meta's review
              // pipeline flips it to ACTIVE / DISAPPROVED /
              // WITH_ISSUES over the next 5-30 minutes. The
              // performance poller picks up later transitions on
              // every tick.
              //
              // Include ad_review_feedback for ads so a same-cycle
              // DISAPPROVED (rare but possible) surfaces the Meta
              // explanation without a second round trip. Soft-fail
              // if the status fetch errors — the launch itself
              // succeeded, so we persist what we know and let the
              // poller fill in the rest.
              const adStatusResult =
                effective === 'live'
                  ? await getMetaObjectStatus({
                      userId,
                      accessToken: creds.accessToken,
                      connectionMethod: creds.connectionMethod,
                      objectId: ad.id,
                      mode: callerMode,
                      includeAdReviewFeedback: true,
                    })
                  : null;
              const configuredStatusAtLaunch = 'PAUSED';
              const effectiveStatusAtLaunch =
                adStatusResult?.ok && adStatusResult.status
                  ? adStatusResult.status.effectiveStatus
                  : null;
              const adReviewFeedbackAtLaunch =
                adStatusResult?.ok && adStatusResult.status?.adReviewFeedback
                  ? adStatusResult.status.adReviewFeedback
                  : undefined;

              // Persist row + audit.
              const db = getDb();
              await db.insert(schema.launchedAds).values({
                userId,
                generatedCreativeId: variant.id,
                generationJobId,
                conceptId: ctx.conceptId,
                metaCampaignId: campaign.id,
                metaAdSetId: adSet.id,
                metaCreativeId: creative.id,
                metaAdId: ad.id,
                dailyBudgetUsd: ctx.dailyBudgetUsd.toFixed(2),
                optimizationGoal: ctx.optimizationGoal,
                placementType: ctx.placementType,
                // Status mirrors effective: dry_run (mock or env-downgraded
                // live) vs active (real-live; ad is still PAUSED on Meta,
                // 'active' here means it exists on Meta's side).
                status: effective === 'mock' ? 'dry_run' : 'active',
                // Polish-31.0.96: see @mbb/meta-api/status for why we
                // persist both signals. configured_status is always
                // 'PAUSED' right after a successful create — we
                // forced the status on Meta. effective_status is
                // null when the follow-up fetch errored; the poller
                // backfills.
                configuredStatus: configuredStatusAtLaunch,
                effectiveStatus: effectiveStatusAtLaunch,
                // Polish-31.0.96: persist the specific connection the
                // launcher used so the poller can scope its Graph
                // calls to the same row. See Polish-31.0.92 for the
                // analogous explicit-connectionId plumbing on the
                // launcher side.
                connectionId: ctx.connectionId,
                mode: callerMode,
                // Polish-31.0.96: store Meta's ad_review_feedback (if
                // present) under a dedicated key so the UI can
                // expand it on a DISAPPROVED row without parsing the
                // raw-response error blob. Null when the follow-up
                // fetch didn't return one (the usual
                // PENDING_REVIEW case).
                metaResponseRaw: adReviewFeedbackAtLaunch
                  ? { ad_review_feedback: adReviewFeedbackAtLaunch }
                  : undefined,
              });
              await logAuditEvent({
                userId,
                eventType: 'ad_launched',
                eventData: {
                  variant_id: variant.id,
                  generation_job_id: generationJobId,
                  daily_budget_usd: ctx.dailyBudgetUsd,
                  optimization_goal: ctx.optimizationGoal,
                  placement_type: ctx.placementType,
                  meta_campaign_id: campaign.id,
                  meta_ad_set_id: adSet.id,
                  meta_creative_id: creative.id,
                  meta_ad_id: ad.id,
                  caller_mode: callerMode,
                  effective_mode: effective,
                  env_downgrade: isEnvDowngrade,
                },
              });
              return {
                variantId: variant.id,
                ok: true,
                campaignId: campaign.id,
                adSetId: adSet.id,
                creativeId: creative.id,
                adId: ad.id,
              };
            } catch (err) {
              const errorMessage = err instanceof Error ? err.message : String(err);
              const rejectedByMeta = err instanceof MetaCreateError && err.metaErrorCode != null;
              // Polish-3.5: surface the raw Meta body (when we have it)
              // on launched_ads.meta_response_raw so the UI / Telegram
              // can render error_user_msg + fbtrace_id instead of the
              // generic "Invalid parameter".
              const metaResponseRaw =
                err instanceof MetaCreateError && err.rawResponse !== undefined
                  ? (err.rawResponse as Record<string, unknown>)
                  : undefined;

              // Polish-28.4.7 Commit 105: per-variant orphan cleanup only
              // deletes THIS variant's ad set. The shared campaign lives
              // — sibling variants may have succeeded under it, and even
              // if all fail, a stray empty campaign is a low-cost
              // annoyance vs the risk of deleting a campaign whose
              // sibling variant just finished creating.
              const cleanup: {
                attempted: boolean;
                adSet: { id: string; ok: boolean; error?: string } | null;
              } = { attempted: false, adSet: null };
              if (createdAdSetId) {
                cleanup.attempted = true;
                const r = await deleteAdSet({
                  userId,
                  accessToken: creds.accessToken,
                  connectionMethod: creds.connectionMethod,
                  objectId: createdAdSetId,
                  mode: callerMode,
                  generationJobId,
                });
                cleanup.adSet = { id: createdAdSetId, ok: r.ok, error: r.errorMessage };
                await logAuditEvent({
                  userId,
                  eventType: 'meta_orphan_cleanup',
                  eventData: {
                    variant_id: variant.id,
                    generation_job_id: generationJobId,
                    triggering_error: errorMessage,
                    adset_cleanup: cleanup.adSet,
                    caller_mode: callerMode,
                    effective_mode: effective,
                  },
                });
              }

              // Polish-28.4.7 Commit 105: the shared campaign always
              // persists on the failed-variant row so the operator can
              // trace the launch back to it in Ads Manager. Per-variant
              // ad-set id is nulled only when cleanup succeeded.
              const persistCampaignId = sharedCampaign.id;
              const persistAdSetId = createdAdSetId && cleanup.adSet?.ok ? null : createdAdSetId;

              const db = getDb();
              await db.insert(schema.launchedAds).values({
                userId,
                generatedCreativeId: variant.id,
                generationJobId,
                conceptId: ctx.conceptId,
                metaCampaignId: persistCampaignId,
                metaAdSetId: persistAdSetId,
                dailyBudgetUsd: ctx.dailyBudgetUsd.toFixed(2),
                optimizationGoal: ctx.optimizationGoal,
                placementType: ctx.placementType,
                status: rejectedByMeta ? 'rejected_by_meta' : 'launch_failed',
                // Polish-31.0.96: the launcher-side status snapshot for
                // a failed row is "we tried to create PAUSED on Meta
                // but didn't get a usable id." configured_status is
                // PAUSED when Meta accepted the earlier calls of the
                // pipeline (there IS a campaign / ad set id), null
                // when nothing was created. effective_status stays
                // null — Meta never reported one.
                configuredStatus: persistCampaignId ? 'PAUSED' : null,
                effectiveStatus: null,
                connectionId: ctx.connectionId,
                mode: callerMode,
                errorMessage,
                metaResponseRaw,
              });
              await logAuditEvent({
                userId,
                eventType: rejectedByMeta ? 'ad_rejected_by_meta' : 'ad_launch_failed',
                eventData: {
                  variant_id: variant.id,
                  generation_job_id: generationJobId,
                  error: errorMessage,
                  caller_mode: callerMode,
                  effective_mode: effective,
                  cleanup_attempted: cleanup.attempted,
                },
              });
              // Polish-25.8 Commit 48: fire Telegram rejection alert.
              // sendTelegramAlert honors category-enabled + quiet
              // hours + no-op if user isn't linked. Never throws.
              if (rejectedByMeta) {
                try {
                  await sendTelegramAlert({
                    userId,
                    category: 'rejection_alerts_enabled',
                    text: `❌ Ad rejected by Meta.\n\nVariant: ${variant.id.slice(0, 8)}\nError: ${errorMessage.slice(0, 400)}\n\nOpen /launched in the web app for guidance.`,
                  });
                } catch {
                  // ignore
                }
              }
              return { variantId: variant.id, ok: false, rejectedByMeta, error: errorMessage };
            }
          });
        }),
      );
      outcomes.push(...batchResults);
    }

    // 5. Update generated_creatives.status.
    await step.run('update-creative-statuses', async () => {
      const db = getDb();
      const launchedIds = outcomes.filter((o) => o.ok).map((o) => o.variantId);
      const failedIds = outcomes.filter((o) => !o.ok).map((o) => o.variantId);
      if (launchedIds.length > 0) {
        await db
          .update(schema.generatedCreatives)
          .set({ status: 'launched' })
          .where(inArray(schema.generatedCreatives.id, launchedIds));
      }
      if (failedIds.length > 0) {
        await db
          .update(schema.generatedCreatives)
          .set({ status: 'launch_failed' })
          .where(inArray(schema.generatedCreatives.id, failedIds));
      }
    });

    const successCount = outcomes.filter((o) => o.ok).length;
    const rejectedCount = outcomes.filter((o) => o.rejectedByMeta).length;
    const failedCount = outcomes.filter((o) => !o.ok && !o.rejectedByMeta).length;
    const totalBudget = successCount * ctx.dailyBudgetUsd;

    // 6. Increment live-launch counter — per session, on any live success.
    if (effective === 'live' && successCount > 0) {
      await step.run('increment-live-launch-count', () => incrementLiveLaunchCount(userId));
    }

    // 7. Telegram summary.
    const summary = buildSummaryMessage({
      callerMode,
      effective,
      successCount,
      rejectedCount,
      failedCount,
      totalBudget,
      firstErrors: outcomes
        .filter((o) => !o.ok)
        .slice(0, 3)
        .map((o) => o.error ?? 'unknown')
        .filter(Boolean),
    });
    await step.sendEvent('telegram-summary', {
      name: 'telegram/notify.requested',
      data: { userId, message: summary },
    });

    await logAuditEvent({
      userId,
      eventType: 'ad_launch_batch_completed',
      eventData: {
        generation_job_id: generationJobId,
        launched: successCount,
        rejected_by_meta: rejectedCount,
        failed: failedCount,
        total_budget_usd: totalBudget,
        caller_mode: callerMode,
        effective_mode: effective,
        env_downgrade: isEnvDowngrade,
        duration_ms: Date.now() - startedAt,
      },
    });

    return {
      ok: true,
      launched: successCount,
      failed: failedCount,
      rejectedByMeta: rejectedCount,
      totalBudget,
    };
  },
);

class MetaCreateError extends Error {
  constructor(
    message: string,
    public readonly metaErrorCode?: number,
    /** Polish-3.5: raw Meta API response body for forensic display. */
    public readonly rawResponse?: unknown,
  ) {
    super(message);
    this.name = 'MetaCreateError';
  }
}

function buildSummaryMessage(input: {
  callerMode: LaunchMode;
  effective: LaunchMode;
  successCount: number;
  rejectedCount: number;
  failedCount: number;
  totalBudget: number;
  firstErrors: string[];
}): string {
  const { callerMode, effective, successCount, rejectedCount, failedCount, totalBudget } = input;
  const adsLaunched = `${successCount} ad${successCount === 1 ? '' : 's'} launched`;
  const failsClause =
    rejectedCount + failedCount > 0
      ? `, ${rejectedCount} rejected${failedCount > 0 ? ` + ${failedCount} failed` : ''}`
      : '';
  const budgetClause = `Daily budget if all activated: $${totalBudget.toFixed(2)}`;

  if (effective === 'live') {
    let msg = `LIVE: ${adsLaunched} and PAUSED in Meta${failsClause}. ${budgetClause}. Activate them at business.facebook.com/adsmanager.`;
    if (input.firstErrors.length > 0) {
      msg += `\nErrors: ${input.firstErrors.join(' | ')}`;
    }
    return msg;
  }
  if (callerMode === 'live' && effective === 'mock') {
    return `MOCK (BOT_DRY_RUN active) — would have launched ${successCount} ad${
      successCount === 1 ? '' : 's'
    } live. ${budgetClause}. View at /launched.`;
  }
  return `MOCK: ${adsLaunched}${failsClause}. ${budgetClause}. View at /launched.`;
}

async function markJobFailed(
  userId: string,
  generationJobId: string,
  reason: string,
): Promise<void> {
  await logAuditEvent({
    userId,
    eventType: 'ad_launch_rejected',
    eventData: { generation_job_id: generationJobId, reason },
  });
}

function shortId(uuid: string): string {
  return uuid.replace(/-/g, '').slice(0, 6);
}

/**
 * Polish-3.6 media-kind detector.
 *  - Filename extension is the primary signal (works for both Supabase-
 *    hosted images and HeyGen CDN URLs).
 *  - Falls back to the concept's contentType when the extension is
 *    missing (e.g. signed URLs without an extension component).
 *  - Returns 'unsupported' so the caller can fail loud with a clear
 *    error before hitting Meta.
 */
function inferMediaKind(
  fileUrl: string,
  conceptContentType: string,
): 'image' | 'video' | 'unsupported' {
  const lower = fileUrl.toLowerCase();
  if (/\.(jpe?g|png|webp)(\?|#|$)/.test(lower)) return 'image';
  if (/\.(mp4|mov|webm)(\?|#|$)/.test(lower)) return 'video';
  // Extension absent — trust the concept's type. UGC concepts always
  // produce video variants (HeyGen Avatar Mode); static concepts always
  // produce images.
  if (conceptContentType === 'ugc') return 'video';
  if (conceptContentType === 'static') return 'image';
  return 'unsupported';
}
