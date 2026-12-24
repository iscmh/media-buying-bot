import { and, eq, inArray, isNull, notInArray } from 'drizzle-orm';
import { getDb, logAuditEvent, schema } from '@mbb/db';
import { inngest } from '../client';

/**
 * Polish-31.0.83 → Polish-31.0.84 → Polish-31.0.85: Meta data deletion
 * worker.
 *
 * Triggered by /api/meta/data-deletion when Meta webhooks us a signed
 * data-deletion-request. Meta's Platform Terms require us to delete
 * ALL Meta Platform Data derived from or associated with the
 * deauthorizing user — we honor that for BISU connections (the only
 * tokens we can speak for).
 *
 * Scope rules:
 *   - Only `connection_method = 'fb_login_business'` rows are touched.
 *     We can only speak for tokens WE issued.
 *   - Polish-31.0.85 (Issue 5): if the same user ALSO has a non-BISU
 *     active connection (e.g. a legacy manual_system_user_token from
 *     a different Meta app), we do NOT wipe user-scoped Meta tables —
 *     the sibling row's launched_ads / performance / etc. would be
 *     collateral damage. We delete only the BISU meta_connections row
 *     itself + the webhook audit, flag the request as
 *     `ambiguous_ownership`, and log for operator review. Schema gap:
 *     the Meta-derived tables (launched_ads, campaigns, ad_sets, ads,
 *     performance_logs, meta_api_call_logs, meta_pages) don't carry a
 *     meta_connection_id FK — a future additive migration should add
 *     that so the cascade can be scoped precisely.
 *   - When the user has ONLY BISU connections, we delete the
 *     user-scoped Meta-derived data (same behavior as 0.84).
 *
 * NEVER DELETED (user-owned data, not Meta Platform Data):
 *   - concepts (user-uploaded images/videos)
 *   - generated_creatives (variations our AI produced from user content)
 *   - generation_jobs (user's generation history)
 *   - users / tool_connections / ai_provider_connections
 *   - Supabase Storage uploads
 *   - audit_logs / error_log (we retain audit trail; per-row Meta-object
 *     redaction is a future additive migration to be run manually by
 *     the operator — see the Polish-31.0.85 report for the one-off SQL)
 *
 * The audit row written at the end carries meta_user_id,
 * confirmation_code, rows_deleted (per table), and completed_at — the
 * /data-deletion-status page reads it to show "complete" to the user.
 *
 * On the companion meta_deletion_requests tracking row, the worker
 * updates completion_status to one of:
 *   - complete            — the user had only BISU; delete ran
 *   - identity_unresolved — no matching connection found
 *   - ambiguous           — user has a sibling non-BISU; limited delete
 *   - failed              — transaction rolled back
 */
export const metaDataDeletion = inngest.createFunction(
  { id: 'meta-data-deletion', name: 'Meta data deletion', retries: 3 },
  { event: 'meta/data-deletion.requested' },
  async ({ event, step }) => {
    const { metaUserId, confirmationCode } = event.data;
    const db = getDb();

    // 1. Find connections our app issued that match the Meta user —
    //    Polish-31.0.88 (FIX 8): BOTH BISU and USER-OAuth rows, since
    //    both are issued under our app and the webhook verified with
    //    our secret. Excludes legacy manual-paste rows.
    const matches = await step.run('find-matching-connections', async () =>
      db
        .select({
          id: schema.metaConnections.id,
          userId: schema.metaConnections.userId,
          systemUserId: schema.metaConnections.systemUserId,
          fbUserId: schema.metaConnections.fbUserId,
          connectionMethod: schema.metaConnections.connectionMethod,
        })
        .from(schema.metaConnections)
        .where(
          and(
            inArray(schema.metaConnections.connectionMethod, [
              'fb_login_business',
              'fb_login_user_oauth',
            ]),
            isNull(schema.metaConnections.deletedAt),
          ),
        )
        .then((rows) =>
          rows.filter((r) => {
            if (r.connectionMethod === 'fb_login_business') {
              return r.systemUserId === metaUserId || r.fbUserId === metaUserId;
            }
            return r.fbUserId === metaUserId;
          }),
        ),
    );

    if (matches.length === 0) {
      // Polish-31.0.85 (Issue 6 fix 4): no match = identity unresolved.
      // Mark the tracking row + audit, but do NOT emit the
      // "deletion_completed" event — the status page would otherwise
      // show "complete" for a user whose data we never actually held.
      await step.run('mark-identity-unresolved', async () => {
        await db
          .update(schema.metaDeletionRequests)
          .set({
            completionStatus: 'identity_unresolved',
            completedAt: new Date(),
            notes: 'no matching fb_login_business / fb_login_user_oauth connection',
          })
          .where(eq(schema.metaDeletionRequests.confirmationCode, confirmationCode));
        await logAuditEvent({
          userId: null,
          eventType: 'meta_data_deletion_identity_unresolved',
          eventData: {
            meta_user_id: metaUserId,
            confirmation_code: confirmationCode,
          },
        });
      });
      return { matched: 0, confirmationCode, deleted: {}, completionStatus: 'identity_unresolved' };
    }

    // 2. Delete Meta-derived data per user, inside one transaction
    //    per user so a partial failure rolls back.
    const summaries: Array<{
      userId: string;
      connectionId: string;
      rowsDeleted: Record<string, number>;
      scope: 'full' | 'limited_ambiguous';
    }> = [];

    for (const row of matches) {
      // Polish-31.0.85 (Issue 5): does this user also hold a sibling
      // non-BISU active connection? If so, user-scoped deletes would
      // over-reach — we can only safely hard-delete the BISU row
      // itself and leave the Meta-derived data to a future, FK-scoped
      // cascade. Schema gap tracked in the Polish-31.0.85 report.
      // Polish-31.0.88 (FIX 8): a sibling is one that this webhook
      // doesn't speak for (not fb_login_business and not
      // fb_login_user_oauth). Both OAuth paths are ours; manual +
      // BYOK rows are not and over-reach risk is only there.
      const siblingNonOurs = await step.run(`check-siblings-${row.id}`, async () =>
        db.query.metaConnections.findFirst({
          where: and(
            eq(schema.metaConnections.userId, row.userId),
            notInArray(schema.metaConnections.connectionMethod, [
              'fb_login_business',
              'fb_login_user_oauth',
            ]),
            isNull(schema.metaConnections.deletedAt),
            isNull(schema.metaConnections.revokedAt),
          ),
          columns: { id: true, connectionMethod: true },
        }),
      );
      const scope: 'full' | 'limited_ambiguous' = siblingNonOurs ? 'limited_ambiguous' : 'full';

      const summary = await step.run(`purge-${row.id}`, async () => {
        return db.transaction(async (tx) => {
          const rowsDeleted: Record<string, number> = {};

          if (scope === 'full') {
            // Meta Graph API call audit — our interactions with Meta on
            // behalf of this user. Delete for Platform-data compliance.
            const metaApiLogs = await tx
              .delete(schema.metaApiCallLogs)
              .where(eq(schema.metaApiCallLogs.userId, row.userId))
              .returning({ id: schema.metaApiCallLogs.id });
            rowsDeleted.meta_api_call_logs = metaApiLogs.length;

            // Performance metrics derived from Meta insights.
            const perfLogs = await tx
              .delete(schema.performanceLogs)
              .where(eq(schema.performanceLogs.userId, row.userId))
              .returning({ id: schema.performanceLogs.id });
            rowsDeleted.performance_logs = perfLogs.length;

            // Daily summary aggregates (derived from Meta data).
            const dailySummaries = await tx
              .delete(schema.dailySummaries)
              .where(eq(schema.dailySummaries.userId, row.userId))
              .returning({ id: schema.dailySummaries.id });
            rowsDeleted.daily_summaries = dailySummaries.length;

            // Launched ads — carries Meta object ids. Cascades through
            // pending_approvals (launchedAdId FK onDelete='cascade').
            const launchedAds = await tx
              .delete(schema.launchedAds)
              .where(eq(schema.launchedAds.userId, row.userId))
              .returning({ id: schema.launchedAds.id });
            rowsDeleted.launched_ads = launchedAds.length;

            // ads → ad_sets → campaigns: launched_ads's generated_creative
            // FK uses restrict, but here we're leaving generated_creatives
            // intact. The Meta-object-id chains (campaigns → ad_sets → ads)
            // cascade on delete per their FKs.
            const ads = await tx
              .delete(schema.ads)
              .where(eq(schema.ads.userId, row.userId))
              .returning({ id: schema.ads.id });
            rowsDeleted.ads = ads.length;

            const adSets = await tx
              .delete(schema.adSets)
              .where(eq(schema.adSets.userId, row.userId))
              .returning({ id: schema.adSets.id });
            rowsDeleted.ad_sets = adSets.length;

            const campaigns = await tx
              .delete(schema.campaigns)
              .where(eq(schema.campaigns.userId, row.userId))
              .returning({ id: schema.campaigns.id });
            rowsDeleted.campaigns = campaigns.length;

            // Meta Pages cache — user's FB pages pulled from Graph API.
            const metaPages = await tx
              .delete(schema.metaPages)
              .where(eq(schema.metaPages.userId, row.userId))
              .returning({ id: schema.metaPages.id });
            rowsDeleted.meta_pages = metaPages.length;
          } else {
            // Polish-31.0.85 (Issue 5): limited delete. User has a
            // sibling non-BISU connection — we cannot distinguish its
            // launched_ads / performance / etc. from the BISU's with
            // the current schema, so we conservatively skip those
            // tables and log "ambiguous_ownership".
            rowsDeleted.meta_api_call_logs = 0;
            rowsDeleted.performance_logs = 0;
            rowsDeleted.daily_summaries = 0;
            rowsDeleted.launched_ads = 0;
            rowsDeleted.ads = 0;
            rowsDeleted.ad_sets = 0;
            rowsDeleted.campaigns = 0;
            rowsDeleted.meta_pages = 0;
          }

          // Finally: the meta_connections row itself. Always deleted —
          // scoped to this specific BISU row id so a sibling manual-
          // paste row for the same user is left alone.
          const connRows = await tx
            .delete(schema.metaConnections)
            .where(eq(schema.metaConnections.id, row.id))
            .returning({ id: schema.metaConnections.id });
          rowsDeleted.meta_connections = connRows.length;

          return { userId: row.userId, connectionId: row.id, rowsDeleted, scope };
        });
      });
      summaries.push(summary);
    }

    // 3. Audit log per user + update the tracking row so
    //    /data-deletion-status can read back the real state.
    const anyAmbiguous = summaries.some((s) => s.scope === 'limited_ambiguous');
    for (const s of summaries) {
      await step.run(`audit-${s.connectionId}`, async () => {
        await logAuditEvent({
          userId: s.userId,
          eventType:
            s.scope === 'limited_ambiguous'
              ? 'meta_data_deletion_completed_ambiguous'
              : 'meta_data_deletion_completed',
          eventData: {
            meta_user_id: metaUserId,
            confirmation_code: confirmationCode,
            connection_id: s.connectionId,
            rows_deleted: s.rowsDeleted,
            scope: s.scope,
            completed_at: new Date().toISOString(),
            notes:
              s.scope === 'limited_ambiguous'
                ? 'ambiguous ownership — sibling non-BISU connection present; Meta-derived tables skipped'
                : undefined,
          },
        });
      });
    }

    const aggregate: Record<string, number> = {};
    for (const s of summaries) {
      for (const [table, count] of Object.entries(s.rowsDeleted)) {
        aggregate[table] = (aggregate[table] ?? 0) + count;
      }
    }

    await step.run('update-tracking-row', async () => {
      await db
        .update(schema.metaDeletionRequests)
        .set({
          completionStatus: anyAmbiguous ? 'ambiguous' : 'complete',
          completedAt: new Date(),
          rowsDeletedJson: aggregate,
          notes: anyAmbiguous
            ? 'ambiguous ownership for at least one match — see audit log'
            : undefined,
        })
        .where(eq(schema.metaDeletionRequests.confirmationCode, confirmationCode));
    });

    return {
      matched: matches.length,
      confirmationCode,
      deleted: aggregate,
      completionStatus: anyAmbiguous ? 'ambiguous' : 'complete',
    };
  },
);
