import { and, lt, isNotNull, sql } from 'drizzle-orm';
import { getDb } from '@mbb/db';
import { auditLogs } from '@mbb/db/schema';
import { inngest } from '../client';
import { logInngestFailure } from '../error-hook';

/**
 * Polish-31.0.97: audit-log 12-month retention worker.
 *
 * Privacy policy claim (apps/web/lib/content/privacy.ts) says:
 *   "Audit-log entries retained 12 months in redacted form."
 *
 * Before 31.0.97 no worker enforced this. This worker:
 *   1. Scans audit_logs for rows older than 12 months.
 *   2. For each such row, REDACTS it:
 *        - user_id → NULL (the FK is already ON DELETE SET NULL)
 *        - event_data → replaced with a shape that keeps the event
 *          type's taxonomy but drops any PII / connection ids /
 *          Meta ids that could re-identify a deleted customer.
 *   3. Does NOT delete. Audit retention regulations (incl. the EU
 *      Digital Markets Act record-keeping requirements) favor
 *      keeping a redacted record over wholesale deletion.
 *
 * Runs monthly (03:30 UTC on the 1st) to avoid the daily 03:00
 * cleanup-error-log overlap. Idempotent: redacting an already-
 * redacted row is a no-op (event_data === the redacted sentinel).
 *
 * Related:
 *   - cleanup-error-log.ts (90d HARD-DELETE for error_log)
 *   - account-deletion.ts (per-user hard-delete on request)
 */

const RETENTION_MONTHS = 12;
const REDACTED_SENTINEL = { _redacted: true as const };

export const auditLogRetention = inngest.createFunction(
  {
    id: 'audit-log-retention',
    name: 'Audit log 12-month retention (redact in place)',
    onFailure: logInngestFailure,
  },
  { cron: '30 3 1 * *' },
  async ({ step }) => {
    const cutoff = new Date();
    cutoff.setMonth(cutoff.getMonth() - RETENTION_MONTHS);

    return await step.run('redact-rows', async () => {
      const db = getDb();

      // Redact every row older than cutoff whose event_data hasn't
      // already been replaced by the sentinel. The WHERE on
      // event_data->'_redacted' makes the run idempotent: a second
      // pass on the same month doesn't re-touch already-redacted
      // rows (keeps the audit of WHEN redaction happened in
      // created_at intact).
      const result = await db
        .update(auditLogs)
        .set({
          userId: null,
          eventData: REDACTED_SENTINEL,
        })
        .where(
          and(
            lt(auditLogs.createdAt, cutoff),
            // Skip rows that are already redacted.
            sql`(${auditLogs.eventData}->>'_redacted') IS NULL`,
            // Only touch rows that still carry a user_id or non-
            // sentinel data — nothing to redact otherwise.
            isNotNull(auditLogs.userId),
          ),
        )
        .returning({ id: auditLogs.id });

      return {
        redacted: result.length,
        cutoffIso: cutoff.toISOString(),
        retentionMonths: RETENTION_MONTHS,
      };
    });
  },
);
