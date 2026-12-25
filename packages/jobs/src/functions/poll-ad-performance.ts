import { and, eq, inArray } from 'drizzle-orm';
import {
  getAdInsights,
  getMetaObjectStatus,
  type AdInsights,
  type LaunchMode,
} from '@mbb/meta-api';
import {
  assertDailyLaunchBudgetCap,
  decryptSecret,
  getDb,
  logAuditEvent,
  resolveActiveMetaConnectionId,
  schema,
} from '@mbb/db';
import { evaluatePerformance } from '@mbb/shared';
import { inngest } from '../client';

/**
 * Polish-31.0.85 SECURITY NOTE (Issue 1): any Inngest runs persisted
 * BEFORE Polish-31.0.85 may contain plaintext access tokens inside
 * their step.run output history (step name 'load-user-<userId>'). This
 * file no longer returns `accessToken` from any step.run — tokens are
 * fetched + decrypted INSIDE the step that uses them. Operator action:
 * see the Polish-31.0.85 rotation playbook for how to invalidate any
 * BISU tokens that may be in Inngest's historical event storage from
 * pre-0.85 runs.
 */

/**
 * Polish-31.0.96: load a token by the specific meta_connections row id.
 *
 * Returns one of three outcomes:
 *   - { kind: 'ok', ... }: connection is active, decrypted ok.
 *   - { kind: 'revoked' }: the row exists but is revoked / deleted /
 *     not status='active'. Caller must STOP polling this ad and mark
 *     it polling_paused_awaiting_reconnect. Must NOT fall back to
 *     another connection — the launcher used this specific row and
 *     the user's other connections may belong to a different ad
 *     account, business, or app.
 *   - { kind: 'missing' }: the row was deleted entirely (ON DELETE
 *     SET NULL left connection_id=NULL). Caller may fall back to
 *     resolveActiveMetaConnectionId as a legacy safety net and audit
 *     the fallback.
 */
async function loadTokenForConnectionId(
  connectionId: string,
): Promise<
  | { kind: 'ok'; accessToken: string; connectionMethod: string | null }
  | { kind: 'revoked'; reason: 'revoked' | 'deleted' | 'inactive' | 'no_token' }
  | { kind: 'missing' }
> {
  const db = getDb();
  const metaConn = await db.query.metaConnections.findFirst({
    where: eq(schema.metaConnections.id, connectionId),
    columns: {
      accessTokenEncrypted: true,
      connectionMethod: true,
      status: true,
      revokedAt: true,
      deletedAt: true,
    },
  });
  if (!metaConn) return { kind: 'missing' };
  if (metaConn.revokedAt) return { kind: 'revoked', reason: 'revoked' };
  if (metaConn.deletedAt) return { kind: 'revoked', reason: 'deleted' };
  if (metaConn.status !== 'active') return { kind: 'revoked', reason: 'inactive' };
  if (!metaConn.accessTokenEncrypted) return { kind: 'revoked', reason: 'no_token' };
  try {
    return {
      kind: 'ok',
      accessToken: await decryptSecret(metaConn.accessTokenEncrypted),
      connectionMethod: metaConn.connectionMethod ?? null,
    };
  } catch {
    return { kind: 'revoked', reason: 'no_token' };
  }
}

/**
 * Legacy safety net for pre-0.96 rows (connection_id=NULL): fall back
 * to the shared resolver. Never used when the row carries an explicit
 * connection_id. An audit event fires on every fallback so operators
 * can see the pattern decaying as 0.96 rows replace 0.95-and-earlier
 * ones.
 */
async function loadTokenForUserFallback(
  userId: string,
): Promise<
  | {
      kind: 'ok';
      accessToken: string;
      connectionMethod: string | null;
      resolvedConnectionId: string;
    }
  | { kind: 'none' }
> {
  const resolved = await resolveActiveMetaConnectionId(userId);
  if (!resolved) return { kind: 'none' };
  const token = await loadTokenForConnectionId(resolved.id);
  if (token.kind !== 'ok') return { kind: 'none' };
  return {
    kind: 'ok',
    accessToken: token.accessToken,
    connectionMethod: token.connectionMethod,
    resolvedConnectionId: resolved.id,
  };
}

/**
 * Polish-5: shape an AdInsights into the columns we write on every poll.
 * Pure — exposed for unit testing. The poller calls it inline below; the
 * test mocks getAdInsights and asserts this is what gets handed to the
 * launched_ads UPDATE.
 */
export function buildSnapshotUpdate(m: AdInsights, windowKind: string) {
  return {
    metaSpendUsd: m.spendUsd.toFixed(2),
    metaImpressions: m.impressions,
    metaClicks: m.clicks,
    metaConversions: m.conversions,
    // Polish-25.7 Commit 39: persist real conversion value from Meta
    // insights action_values. Zero when Meta didn't return value data;
    // dashboard + /launched fall back to user_settings.
    // assumed_conversion_value_usd × conversions in that case.
    conversionValueUsd: m.conversionValueUsd.toFixed(2),
    currentSpend: m.spendUsd.toFixed(2),
    currentImpressions: m.impressions,
    currentClicks: m.clicks,
    currentCtr: m.ctrPct.toFixed(4),
    currentCpc: m.cpcUsd.toFixed(4),
    currentConversions: m.conversions,
    currentFrequency: m.frequency.toFixed(4),
    currentWindowKind: windowKind,
  };
}

/**
 * Phase 5: scheduled poll across every active launched_ads row. Runs
 * every 30 minutes via Inngest cron; per-user `polling_interval_minutes`
 * gates rows so a user who wants 60-min cadence only gets polled every
 * other tick (we compare last_polled_at + interval ≤ now).
 *
 * Per-ad pipeline:
 *   - getAdInsights via callMeta (mock honors BOT_DRY_RUN)
 *   - UPDATE launched_ads with spend / impressions / clicks / conversions
 *   - evaluatePerformance against user thresholds + remaining launch cap
 *   - If kill / scale: INSERT pending_approvals + sendEvent telegram/notify
 *     with an inline keyboard (Confirm / Skip)
 *
 * Failure isolation: per-ad errors land in the per-ad audit log; siblings
 * continue. The job never throws — Inngest dashboard sees a clean run
 * even when one ad's poll hit a rate limit.
 */

const CONCURRENCY = 5;

export const pollAdPerformance = inngest.createFunction(
  { id: 'poll-ad-performance', name: 'Poll ad performance', retries: 1 },
  // Inngest cron: every 30 minutes. Cron-fired event has empty data.
  { cron: '*/30 * * * *' },
  async ({ step }) => {
    const tickAt = new Date();

    // 1. Distinct user IDs with at least one ad in a state that gets
    //    polled. 'active' is the real-live state; 'dry_run' rows also
    //    poll so dev BOT_DRY_RUN sees the loop run end-to-end. Killed /
    //    rejected / failed rows are terminal — skip them.
    const userIds = await step.run('select-active-users', async () => {
      const db = getDb();
      const rows = await db
        .selectDistinct({ userId: schema.launchedAds.userId })
        .from(schema.launchedAds)
        .where(inArray(schema.launchedAds.status, ['active', 'dry_run']));
      return rows.map((r) => r.userId);
    });

    if (userIds.length === 0) {
      return { ok: true, polledUsers: 0, polledAds: 0 };
    }

    let totalPolled = 0;

    for (const userId of userIds) {
      // Per-user setup (one fetch per user — keeps the inner ad loop
      // cheap on shared state).
      const ctx = await step.run(`load-user-${userId}`, async () => {
        const db = getDb();
        const settings = await db.query.userSettings.findFirst({
          where: eq(schema.userSettings.userId, userId),
          columns: {
            pollingIntervalMinutes: true,
            killMaxCpcUsd: true,
            killNoConvSpendUsd: true,
            killMinCtrPct: true,
            scaleMinRoas: true,
            scaleMinSpendUsd: true,
            scaleIncrementPct: true,
            scaleMaxDailyBudgetUsd: true,
            scaleSuccessCount: true,
          },
        });
        if (!settings) return null;

        // Active ads ripe for polling — i.e. either never polled, or
        // last_polled_at older than the user's interval.
        const intervalMs = settings.pollingIntervalMinutes * 60_000;
        const cutoff = new Date(tickAt.getTime() - intervalMs + 60_000); // 1-min grace
        const ads = await db.query.launchedAds.findMany({
          where: and(
            eq(schema.launchedAds.userId, userId),
            inArray(schema.launchedAds.status, ['active', 'dry_run']),
          ),
          columns: {
            id: true,
            metaAdId: true,
            metaAdSetId: true,
            dailyBudgetUsd: true,
            mode: true,
            lastPolledAt: true,
            status: true,
            // Polish-31.0.96: the launcher-written connectionId. NULL
            // on pre-0.96 rows — the per-ad step below falls back to
            // the shared resolver with an audit event.
            connectionId: true,
            // Polish-31.0.96: previous effective_status so the per-ad
            // step can detect a transition and fire a Telegram ping
            // only on the delta.
            effectiveStatus: true,
          },
        });
        const ripe = ads.filter((a) => !a.lastPolledAt || a.lastPolledAt < cutoff);

        // Pending approvals for these ads — used to short-circuit
        // double-prompting in the decision engine.
        const pending = ripe.length
          ? await db.query.pendingApprovals.findMany({
              where: and(
                eq(schema.pendingApprovals.userId, userId),
                eq(schema.pendingApprovals.status, 'pending'),
                inArray(
                  schema.pendingApprovals.launchedAdId,
                  ripe.map((a) => a.id),
                ),
              ),
              columns: { launchedAdId: true },
            })
          : [];
        // Return as array — Inngest's Jsonify won't preserve a Set.
        // Caller reconstructs.
        const pendingAdIdArray: string[] = pending.map((p) => p.launchedAdId);

        // Polish-31.0.85 (Issue 1): we NO LONGER decrypt the access
        // token here — doing so would persist plaintext to Inngest's
        // step output history. The per-ad step below decrypts fresh
        // for each call and lets the local binding drop out of scope.
        // Only non-sensitive identifiers leave this closure.
        return { settings, ripe, pendingAdIdArray };
      });

      if (!ctx) continue;
      if (ctx.ripe.length === 0) continue;
      const pendingAdIds = new Set(ctx.pendingAdIdArray);

      // Remaining daily launch cap — fed into the decision engine so a
      // proposed scale can't blow past the user's daily commit cap.
      const cap = await step.run(`launch-cap-${userId}`, async () =>
        assertDailyLaunchBudgetCap(userId, 0),
      );
      const remainingDailyLaunchBudgetUsd = cap.allowed
        ? cap.remainingUsd
        : Math.max(0, cap.capUsd - cap.committedTodayUsd);

      // Poll in concurrency-capped batches.
      for (let i = 0; i < ctx.ripe.length; i += CONCURRENCY) {
        const batch = ctx.ripe.slice(i, i + CONCURRENCY);
        await Promise.all(
          batch.map((ad) =>
            step.run(`poll-${ad.id}`, async () => {
              if (!ad.metaAdId) {
                return { ok: false, reason: 'no meta_ad_id' };
              }
              const mode: LaunchMode = ad.mode === 'live' ? 'live' : 'mock';
              const db = getDb();

              // Polish-31.0.96: connection scoping. Primary path:
              // use the specific connection the launcher recorded
              // on the row. Legacy path (pre-0.96 rows with
              // connection_id=NULL): fall back to the shared
              // resolver with an audit event, mirroring the
              // Polish-31.0.92 launcher safety net.
              //
              // When the row's connection has been revoked /
              // deleted / deactivated, we do NOT fall back to
              // another connection — that would silently re-point
              // polling at a different ad account and skew the
              // insights numbers. Instead we mark the row
              // polling_paused_awaiting_reconnect so the UI shows
              // the operator exactly which ad is affected.
              let creds: { accessToken: string; connectionMethod: string | null };
              if (ad.connectionId) {
                const token = await loadTokenForConnectionId(ad.connectionId);
                if (token.kind === 'revoked') {
                  await db
                    .update(schema.launchedAds)
                    .set({
                      status: 'polling_paused_awaiting_reconnect',
                      lastPolledAt: tickAt,
                    })
                    .where(eq(schema.launchedAds.id, ad.id));
                  await logAuditEvent({
                    userId,
                    eventType: 'meta_poller_connection_revoked_skip',
                    eventData: {
                      launched_ad_id: ad.id,
                      connection_id: ad.connectionId,
                      reason: token.reason,
                    },
                  });
                  return { ok: false, reason: `connection ${token.reason}` };
                }
                if (token.kind === 'missing') {
                  // meta_connections row was hard-deleted — the
                  // ON DELETE SET NULL FK nulled connection_id
                  // behind the scenes, but this closure still has
                  // the stale id. Treat as legacy fallback path.
                  await logAuditEvent({
                    userId,
                    eventType: 'meta_poller_connection_row_missing',
                    eventData: {
                      launched_ad_id: ad.id,
                      connection_id: ad.connectionId,
                    },
                  });
                  const fallback = await loadTokenForUserFallback(userId);
                  if (fallback.kind !== 'ok') {
                    return { ok: false, reason: 'no fallback connection' };
                  }
                  creds = {
                    accessToken: fallback.accessToken,
                    connectionMethod: fallback.connectionMethod,
                  };
                } else {
                  creds = {
                    accessToken: token.accessToken,
                    connectionMethod: token.connectionMethod,
                  };
                }
              } else {
                // Legacy pre-0.96 row. Fire an audit event so the
                // pattern is visible and ops can backfill later.
                await logAuditEvent({
                  userId,
                  eventType: 'meta_poller_legacy_row_no_connection_id',
                  eventData: { launched_ad_id: ad.id },
                });
                const fallback = await loadTokenForUserFallback(userId);
                if (fallback.kind !== 'ok') {
                  return { ok: false, reason: 'no legacy fallback connection' };
                }
                creds = {
                  accessToken: fallback.accessToken,
                  connectionMethod: fallback.connectionMethod,
                };
              }

              // Polish-31.0.96: sync effective_status alongside
              // insights. Soft-fail the status fetch — the insights
              // fetch below still runs so we don't lose snapshot
              // data because Meta flaked on the status endpoint.
              const statusResult = await getMetaObjectStatus({
                userId,
                accessToken: creds.accessToken,
                connectionMethod: creds.connectionMethod,
                objectId: ad.metaAdId,
                mode,
                includeAdReviewFeedback: true,
              });
              const previousEffectiveStatus = ad.effectiveStatus;
              let currentEffectiveStatus: string | null = previousEffectiveStatus ?? null;
              let currentConfiguredStatus: string | null = null;
              let currentAdReviewFeedback: Record<string, unknown> | undefined;
              if (statusResult.ok && statusResult.status) {
                currentEffectiveStatus = statusResult.status.effectiveStatus;
                currentConfiguredStatus = statusResult.status.configuredStatus;
                currentAdReviewFeedback = statusResult.status.adReviewFeedback;
              }

              const insightsResult = await getAdInsights({
                userId,
                accessToken: creds.accessToken,
                connectionMethod: creds.connectionMethod,
                adId: ad.metaAdId,
                mode,
              });
              if (!insightsResult.ok || !insightsResult.insights) {
                await logAuditEvent({
                  userId,
                  eventType: 'poll_insights_failed',
                  eventData: {
                    launched_ad_id: ad.id,
                    error: insightsResult.errorMessage,
                  },
                });
                return { ok: false };
              }
              const m = insightsResult.insights;

              await db
                .update(schema.launchedAds)
                .set({
                  lastPolledAt: tickAt,
                  ...buildSnapshotUpdate(m, 'last_7d'),
                  // Polish-31.0.96: write both statuses. Null-safe:
                  // on a soft-failed status fetch we leave the
                  // existing value by writing null-coalescing in
                  // the UPDATE. Drizzle doesn't offer COALESCE
                  // sugar here, so we conditionally include the
                  // keys only when we got fresh values.
                  ...(currentConfiguredStatus !== null
                    ? { configuredStatus: currentConfiguredStatus }
                    : {}),
                  ...(statusResult.ok ? { effectiveStatus: currentEffectiveStatus } : {}),
                })
                .where(eq(schema.launchedAds.id, ad.id));

              // Polish-31.0.96: audit transitions + Telegram ping
              // on DISAPPROVED / WITH_ISSUES. We compare against
              // the row-cached previous effective_status.
              if (
                statusResult.ok &&
                currentEffectiveStatus &&
                currentEffectiveStatus !== previousEffectiveStatus
              ) {
                await logAuditEvent({
                  userId,
                  eventType: 'meta_ad_effective_status_changed',
                  eventData: {
                    launched_ad_id: ad.id,
                    previous_effective_status: previousEffectiveStatus,
                    new_effective_status: currentEffectiveStatus,
                  },
                });
                if (
                  currentEffectiveStatus === 'DISAPPROVED' ||
                  currentEffectiveStatus === 'WITH_ISSUES'
                ) {
                  const feedbackSummary = summarizeMetaFeedback(currentAdReviewFeedback);
                  await step.sendEvent('effective-status-alert', {
                    name: 'telegram/notify.requested',
                    data: {
                      userId,
                      message:
                        `⚠️ Ad ${ad.id.slice(0, 8)} is now ${currentEffectiveStatus}` +
                        (previousEffectiveStatus ? ` (was ${previousEffectiveStatus})` : '') +
                        (feedbackSummary ? `\nMeta feedback: ${feedbackSummary}` : '') +
                        `\nOpen /launched for details.`,
                      alertCategory: 'rejection_alerts_enabled',
                    },
                  });
                }
              }

              // Polish-31.0.96: scale/kill evaluation is gated on
              // effective_status. A PAUSED / DISAPPROVED /
              // PENDING_REVIEW / WITH_ISSUES ad is not spending on
              // Meta's side, so there's no useful kill / scale
              // decision to make. Only ACTIVE is eligible. Legacy
              // (effective_status=null) rows that managed a prior
              // active launch get a one-cycle grace via the
              // `legacy` branch below — we keep evaluating them
              // until the first status fetch fills the column so
              // operators aren't frozen out by the migration.
              const effectiveForGate = currentEffectiveStatus;
              const isLegacyNullEffective = effectiveForGate === null;
              const isScaleKillEligible = effectiveForGate === 'ACTIVE' || isLegacyNullEffective;
              if (!isScaleKillEligible) {
                await logAuditEvent({
                  userId,
                  eventType: 'meta_ad_scale_skipped_ineffective_status',
                  eventData: {
                    launched_ad_id: ad.id,
                    effective_status: effectiveForGate,
                  },
                });
                return { ok: true, decision: 'skipped_by_effective_status' };
              }

              // Decision engine.
              const decision = evaluatePerformance({
                currentDailyBudgetUsd: Number(ad.dailyBudgetUsd),
                metrics: m,
                hasPendingApproval: pendingAdIds.has(ad.id),
                settings: {
                  killMaxCpcUsd: Number(ctx.settings.killMaxCpcUsd),
                  killNoConvSpendUsd: Number(ctx.settings.killNoConvSpendUsd),
                  killMinCtrPct: Number(ctx.settings.killMinCtrPct),
                  scaleMinRoas: Number(ctx.settings.scaleMinRoas),
                  scaleMinSpendUsd: Number(ctx.settings.scaleMinSpendUsd),
                  scaleIncrementPct: Number(ctx.settings.scaleIncrementPct),
                  scaleMaxDailyBudgetUsd: Number(ctx.settings.scaleMaxDailyBudgetUsd),
                  scaleSuccessCount: ctx.settings.scaleSuccessCount,
                  remainingDailyLaunchBudgetUsd,
                },
              });

              // Polish-7: structured diagnostic logging for every evaluator decision.
              console.log(
                `[evaluator] ad=${ad.id} decision=${decision.action} reason=${decision.reason ?? 'n/a'} ` +
                  `spend=$${m.spendUsd.toFixed(2)} cpc=$${m.cpcUsd.toFixed(2)} ctr=${m.ctrPct.toFixed(2)}% conv=${m.conversions}`,
              );

              if (decision.action === 'no_action') {
                return { ok: true, decision: 'no_action' };
              }

              // Insert pending_approvals row + dispatch Telegram prompt.
              const approvalId = await createPendingApproval({
                userId,
                launchedAdId: ad.id,
                actionType: decision.action,
                proposedBudgetUsd: decision.proposedBudgetUsd ?? null,
                fromBudgetUsd: Number(ad.dailyBudgetUsd),
                reason: decision.reason,
              });

              // Mark the *_recommended_* columns so the UI can show
              // "kill recommended" / "scale recommended" badges before
              // the user acts.
              const recommendedAt = new Date();
              if (decision.action === 'kill') {
                await db
                  .update(schema.launchedAds)
                  .set({
                    killRecommendedAt: recommendedAt,
                    killRecommendedReason: decision.reason,
                  })
                  .where(eq(schema.launchedAds.id, ad.id));
              } else {
                await db
                  .update(schema.launchedAds)
                  .set({
                    scaleRecommendedAt: recommendedAt,
                    scaleRecommendedToUsd:
                      decision.proposedBudgetUsd != null
                        ? decision.proposedBudgetUsd.toFixed(2)
                        : null,
                    scaleRecommendedReason: decision.reason,
                  })
                  .where(eq(schema.launchedAds.id, ad.id));
              }

              const summary = buildPromptMessage({
                action: decision.action,
                reason: decision.reason,
                metrics: m,
                fromBudgetUsd: Number(ad.dailyBudgetUsd),
                proposedBudgetUsd: decision.proposedBudgetUsd,
                capApplied: decision.scaleCapApplied,
              });

              await step.sendEvent('approval-prompt', {
                name: 'telegram/notify.requested',
                data: {
                  userId,
                  message: summary,
                  // Polish-25.8 Commit 48: gate on the user's per-
                  // category enable + quiet-hours prefs.
                  alertCategory:
                    decision.action === 'kill' ? 'kill_alerts_enabled' : 'scale_alerts_enabled',
                  inlineButtons: [
                    [
                      {
                        text: decision.action === 'kill' ? '✅ Confirm Kill' : '✅ Confirm Scale',
                        callbackData: `approve:${approvalId}:confirm`,
                      },
                      { text: '⏭ Skip', callbackData: `approve:${approvalId}:skip` },
                    ],
                  ],
                },
              });

              await logAuditEvent({
                userId,
                eventType: 'kill_scale_recommended',
                eventData: {
                  launched_ad_id: ad.id,
                  approval_id: approvalId,
                  action: decision.action,
                  reason: decision.reason,
                  proposed_budget_usd: decision.proposedBudgetUsd ?? null,
                  scale_cap_applied: decision.scaleCapApplied ?? null,
                },
              });

              return { ok: true, decision: decision.action, approvalId };
            }),
          ),
        );
        totalPolled += batch.length;
      }
    }

    return { ok: true, polledUsers: userIds.length, polledAds: totalPolled };
  },
);

async function createPendingApproval(input: {
  userId: string;
  launchedAdId: string;
  actionType: 'kill' | 'scale';
  proposedBudgetUsd: number | null;
  fromBudgetUsd: number;
  reason: string;
}): Promise<string> {
  const db = getDb();
  const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
  const proposedPayload =
    input.actionType === 'scale'
      ? {
          new_budget_usd: input.proposedBudgetUsd,
          from_budget_usd: input.fromBudgetUsd,
        }
      : {};
  const [row] = await db
    .insert(schema.pendingApprovals)
    .values({
      userId: input.userId,
      launchedAdId: input.launchedAdId,
      actionType: input.actionType,
      proposedPayload,
      reason: input.reason,
      expiresAt,
    })
    .returning({ id: schema.pendingApprovals.id });
  return row!.id;
}

function buildPromptMessage(input: {
  action: 'kill' | 'scale';
  reason: string;
  metrics: {
    spendUsd: number;
    impressions: number;
    clicks: number;
    conversions: number;
    ctrPct: number;
    cpcUsd: number;
  };
  fromBudgetUsd: number;
  proposedBudgetUsd?: number;
  capApplied:
    | 'first_scales_grace'
    | 'hard_2x'
    | 'settings_max'
    | 'remaining_daily_launch_cap'
    | null
    | undefined;
}): string {
  const { metrics } = input;
  const stats =
    `Spend $${metrics.spendUsd.toFixed(2)} · CTR ${metrics.ctrPct.toFixed(2)}% · ` +
    `CPC $${metrics.cpcUsd.toFixed(2)} · Conv ${metrics.conversions}`;
  if (input.action === 'kill') {
    return `🔻 Recommended: KILL ad\n\n${input.reason}\n${stats}\n\nKill just pauses the ad — reversible in Ads Manager. Tap below.`;
  }
  const capTag = input.capApplied ? ` (capped by ${humanCap(input.capApplied)})` : '';
  return (
    `📈 Recommended: SCALE ad\n\n${input.reason}\n${stats}\n` +
    `Budget: $${input.fromBudgetUsd.toFixed(2)} → $${(input.proposedBudgetUsd ?? input.fromBudgetUsd).toFixed(2)}${capTag}\n\n` +
    `Scale increases daily spend. Tap below.`
  );
}

function humanCap(
  cap: 'first_scales_grace' | 'hard_2x' | 'settings_max' | 'remaining_daily_launch_cap',
): string {
  switch (cap) {
    case 'first_scales_grace':
      return 'first-5-scales +25% cap';
    case 'hard_2x':
      return 'hard 2× per-event cap';
    case 'settings_max':
      return 'your max daily budget';
    case 'remaining_daily_launch_cap':
      return 'remaining daily launch cap';
  }
}

/**
 * Polish-31.0.96: a best-effort one-liner pulled out of Meta's
 * ad_review_feedback blob for the Telegram DISAPPROVED / WITH_ISSUES
 * ping. The full blob is stored on the row. Shape varies by Meta API
 * version and feedback type: we try `global`, then
 * `placement_specific`, then flat string fields. Undefined when no
 * string content is available (rare — Meta usually populates one).
 */
function summarizeMetaFeedback(feedback: Record<string, unknown> | undefined): string | undefined {
  if (!feedback || typeof feedback !== 'object') return undefined;
  const global = feedback['global'];
  if (global && typeof global === 'object') {
    for (const v of Object.values(global as Record<string, unknown>)) {
      if (typeof v === 'string' && v) return v.slice(0, 200);
    }
  }
  const placement = feedback['placement_specific'];
  if (placement && typeof placement === 'object') {
    for (const p of Object.values(placement as Record<string, unknown>)) {
      if (p && typeof p === 'object') {
        for (const v of Object.values(p as Record<string, unknown>)) {
          if (typeof v === 'string' && v) return v.slice(0, 200);
        }
      }
    }
  }
  for (const v of Object.values(feedback)) {
    if (typeof v === 'string' && v) return v.slice(0, 200);
  }
  return undefined;
}
