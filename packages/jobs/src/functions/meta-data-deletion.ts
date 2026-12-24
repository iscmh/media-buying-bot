import { eq, or } from 'drizzle-orm';
import { getDb, logAuditEvent, schema } from '@mbb/db';
import { inngest } from '../client';

/**
 * Polish-31.0.83: Meta data deletion worker.
 *
 * Triggered by /api/meta/data-deletion when Meta webhooks us a
 * signed data-deletion-request. Spec compliance: mark the matching
 * meta_connections row(s) revoked and log the request for audit.
 *
 * TODO (post-launch): full purge of linked ad performance rows +
 * audit-log redaction. For now we soft-revoke the connection, which
 * stops any further Graph API calls against that user's assets. User
 * explicitly scoped this worker to "functional, not exhaustive" for
 * the 31.0.83 release.
 */
export const metaDataDeletion = inngest.createFunction(
  { id: 'meta-data-deletion', name: 'Meta data deletion', retries: 3 },
  { event: 'meta/data-deletion.requested' },
  async ({ event, step }) => {
    const { metaUserId, confirmationCode } = event.data;
    const db = getDb();

    const matches = await step.run('find-matching-connections', async () =>
      db.query.metaConnections.findMany({
        where: or(
          eq(schema.metaConnections.systemUserId, metaUserId),
          eq(schema.metaConnections.fbUserId, metaUserId),
        ),
        columns: { id: true, userId: true },
      }),
    );

    const now = new Date();
    for (const row of matches) {
      await step.run(`revoke-${row.id}`, async () => {
        await db
          .update(schema.metaConnections)
          .set({
            revokedAt: now,
            revokeReason: 'meta_data_deletion',
            status: 'revoked',
          })
          .where(eq(schema.metaConnections.id, row.id));

        await logAuditEvent({
          userId: row.userId,
          eventType: 'meta_data_deletion_applied',
          eventData: {
            connection_id: row.id,
            confirmation_code: confirmationCode,
            meta_user_id: metaUserId,
          },
        });
      });
    }

    if (matches.length === 0) {
      await step.run('log-no-match', async () => {
        await logAuditEvent({
          userId: null,
          eventType: 'meta_data_deletion_no_match',
          eventData: { meta_user_id: metaUserId, confirmation_code: confirmationCode },
        });
      });
    }

    return { matched: matches.length, confirmationCode };
  },
);
