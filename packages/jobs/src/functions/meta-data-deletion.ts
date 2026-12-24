import { and, eq, isNull, or } from 'drizzle-orm';
import { getDb, logAuditEvent, schema } from '@mbb/db';
import { inngest } from '../client';

/**
 * Polish-31.0.83 → Polish-31.0.84: Meta data deletion worker.
 *
 * Triggered by /api/meta/data-deletion when Meta webhooks us a signed
 * data-deletion-request. Meta's Platform Terms require us to delete
 * ALL Meta Platform Data derived from or associated with the
 * deauthorizing user — not just the token record. This worker does
 * that now: it finds the user's BISU `meta_connections` row, hard-
 * deletes every Meta-derived row in the related tables inside a
 * single transaction, and writes an audit row recording what was
 * deleted so /data-deletion-status can report "complete".
 *
 * Scope rules (same as deauth, Polish-31.0.84):
 *   - Only `connection_method = 'fb_login_business'` rows are touched.
 *     We can only speak for tokens WE issued — a sibling manual-paste
 *     connection stays untouched, with no cascade of the user's
 *     launched_ads / performance_logs / etc. because a manual token
 *     may belong to a different Meta app and we have no authority.
 *   - When a user has a BISU row matched, the user's Meta-derived
 *     data (campaigns + ad sets + ads + launched_ads + performance +
 *     meta_pages + meta_api_call_logs) IS deleted globally for that
 *     user — those Meta object ids are Meta Platform Data regardless
 *     of which of our connections actually launched them.
 *
 * NEVER DELETED (user-owned data, not Meta Platform Data):
 *   - concepts (user-uploaded images/videos)
 *   - generated_creatives (variations our AI produced from user content)
 *   - generation_jobs (user's generation history)
 *   - users / tool_connections / ai_provider_connections
 *   - Supabase Storage uploads
 *   - audit_logs (our own records of what we did)
 *
 * The audit row written at the end carries meta_user_id,
 * confirmation_code, rows_deleted (per table), and completed_at — the
 * /data-deletion-status page reads it to show "complete" to the user.
 */
export const metaDataDeletion = inngest.createFunction(
  { id: 'meta-data-deletion', name: 'Meta data deletion', retries: 3 },
  { event: 'meta/data-deletion.requested' },
  async ({ event, step }) => {
    const { metaUserId, confirmationCode } = event.data;
    const db = getDb();

    // 1. Find BISU connections matching the Meta user. Excludes
    //    legacy manual-paste rows (we can't speak for those) and
    //    already-deleted rows.
    const matches = await step.run('find-matching-bisu-connections', async () =>
      db.query.metaConnections.findMany({
        where: and(
          eq(schema.metaConnections.connectionMethod, 'fb_login_business'),
          isNull(schema.metaConnections.deletedAt),
          or(
            eq(schema.metaConnections.systemUserId, metaUserId),
            eq(schema.metaConnections.fbUserId, metaUserId),
          ),
        ),
        columns: { id: true, userId: true },
      }),
    );

    if (matches.length === 0) {
      await step.run('log-no-match', async () => {
        await logAuditEvent({
          userId: null,
          eventType: 'meta_data_deletion_no_match',
          eventData: {
            meta_user_id: metaUserId,
            confirmation_code: confirmationCode,
            reason: 'no_active_fb_login_business_row',
          },
        });
      });
      // Still record a completion row so the status page can report
      // "complete, nothing to delete" to the user who requested it.
      await step.run('log-completed-no-op', async () => {
        await logAuditEvent({
          userId: null,
          eventType: 'meta_data_deletion_completed',
          eventData: {
            meta_user_id: metaUserId,
            confirmation_code: confirmationCode,
            rows_deleted: {},
            completed_at: new Date().toISOString(),
            note: 'no matching fb_login_business connection',
          },
        });
      });
      return { matched: 0, confirmationCode, deleted: {} };
    }

    // 2. Delete Meta-derived data per user, inside one transaction
    //    per user so a partial failure rolls back.
    const summaries: Array<{
      userId: string;
      connectionId: string;
      rowsDeleted: Record<string, number>;
    }> = [];

    for (const row of matches) {
      const summary = await step.run(`purge-${row.id}`, async () => {
        return db.transaction(async (tx) => {
          const rowsDeleted: Record<string, number> = {};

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

          // Finally: the meta_connections row itself. Scoped to this
          // specific BISU row id so a sibling manual-paste row for the
          // same user is left alone.
          const connRows = await tx
            .delete(schema.metaConnections)
            .where(eq(schema.metaConnections.id, row.id))
            .returning({ id: schema.metaConnections.id });
          rowsDeleted.meta_connections = connRows.length;

          return { userId: row.userId, connectionId: row.id, rowsDeleted };
        });
      });
      summaries.push(summary);
    }

    // 3. Audit log per user — this is what /data-deletion-status
    //    reads back to show "complete" to the requester.
    for (const s of summaries) {
      await step.run(`audit-${s.connectionId}`, async () => {
        await logAuditEvent({
          userId: s.userId,
          eventType: 'meta_data_deletion_completed',
          eventData: {
            meta_user_id: metaUserId,
            confirmation_code: confirmationCode,
            connection_id: s.connectionId,
            rows_deleted: s.rowsDeleted,
            completed_at: new Date().toISOString(),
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

    return { matched: matches.length, confirmationCode, deleted: aggregate };
  },
);
