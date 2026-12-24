import { and, eq, lt, sql } from 'drizzle-orm';
import { getDb, logAuditEvent, schema } from '@mbb/db';
import { inngest } from '../client';

/**
 * Polish-31.0.85 (Issue 6 fix 3): nightly retry sweep for Meta data-
 * deletion webhook enqueues that failed on the initial POST. The
 * tracking row created by /api/meta/data-deletion carries
 * enqueue_status='enqueue_failed'; this cron picks those rows up and
 * retries the Inngest send, up to 5 times.
 *
 * On the 5th failed attempt we leave the row where it is (still
 * `enqueue_failed`, 5 attempts) so the operator can inspect — an
 * alert is logged via audit so a monitor can surface it.
 */

const MAX_ATTEMPTS = 5;

export const metaDeletionRetry = inngest.createFunction(
  { id: 'meta-deletion-retry', name: 'Meta deletion retry', retries: 0 },
  // Nightly — 03:17 UTC, outside busy Meta windows.
  { cron: '17 3 * * *' },
  async ({ step }) => {
    const pending = await step.run('find-failed-enqueues', async () => {
      const db = getDb();
      return db.query.metaDeletionRequests.findMany({
        where: and(
          eq(schema.metaDeletionRequests.enqueueStatus, 'enqueue_failed'),
          lt(schema.metaDeletionRequests.enqueueAttempts, MAX_ATTEMPTS),
        ),
        columns: {
          confirmationCode: true,
          metaUserId: true,
          enqueueAttempts: true,
        },
      });
    });

    if (pending.length === 0) return { retried: 0, exhausted: 0 };

    let retried = 0;
    let exhausted = 0;

    for (const row of pending) {
      const nextAttempt = row.enqueueAttempts + 1;
      let status: 'enqueued' | 'enqueue_failed' = 'enqueued';
      let error: string | undefined;
      try {
        await inngest.send({
          name: 'meta/data-deletion.requested',
          data: {
            metaUserId: row.metaUserId,
            confirmationCode: row.confirmationCode,
          },
        });
      } catch (err) {
        status = 'enqueue_failed';
        error = err instanceof Error ? err.message : String(err);
      }

      await step.run(`update-${row.confirmationCode}`, async () => {
        const db = getDb();
        await db
          .update(schema.metaDeletionRequests)
          .set({
            enqueueStatus: status,
            enqueueAttempts: nextAttempt,
            lastAttemptAt: new Date(),
            notes: error ? `retry attempt ${nextAttempt} failed: ${error}` : sql`notes`,
          })
          .where(eq(schema.metaDeletionRequests.confirmationCode, row.confirmationCode));
      });

      if (status === 'enqueued') retried += 1;
      if (status === 'enqueue_failed' && nextAttempt >= MAX_ATTEMPTS) {
        exhausted += 1;
        await logAuditEvent({
          userId: null,
          eventType: 'meta_data_deletion_retry_exhausted',
          eventData: {
            confirmation_code: row.confirmationCode,
            meta_user_id: row.metaUserId,
            attempts: nextAttempt,
            last_error: error,
          },
        });
      }
    }

    return { retried, exhausted, considered: pending.length };
  },
);
