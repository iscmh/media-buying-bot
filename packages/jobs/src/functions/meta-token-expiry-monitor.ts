import { and, gt, isNull, lt, sql } from 'drizzle-orm';
import { getDb, logAuditEvent, schema } from '@mbb/db';
import { inngest } from '../client';

/**
 * Polish-31.0.88 (FIX 7): Meta token expiry monitor.
 *
 * Every 6 hours, scan `meta_connections` for rows whose
 * `token_expires_at` is within the next 7 days (and still active), and
 * fire a Telegram ping so the operator reconnects before Meta rejects
 * the token mid-launch. We never mark the row revoked here — that
 * happens when a real Meta call actually fails. This is a warning
 * channel.
 *
 * BISU connections (fb_login_business) are intentionally included even
 * though they are "non-expiring" — Meta can and does invalidate BISU
 * tokens for policy reasons, and when it does the callback writes a
 * `token_expires_at`. The cron treats that uniformly.
 *
 * To avoid flooding the operator we audit a `meta_token_expiry_warned_at`
 * event per connection and page the user at most once per 24-hour
 * window per connection — the audit log is scanned with a cheap exists
 * check before sending.
 */
export const metaTokenExpiryMonitor = inngest.createFunction(
  { id: 'meta-token-expiry-monitor', name: 'Meta token expiry monitor' },
  { cron: '0 */6 * * *' },
  async ({ step }) => {
    const db = getDb();
    const now = new Date();
    const horizon = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);

    const soonExpiring = await step.run('find-soon-expiring', async () => {
      return db
        .select({
          id: schema.metaConnections.id,
          userId: schema.metaConnections.userId,
          tokenExpiresAt: schema.metaConnections.tokenExpiresAt,
          connectionMethod: schema.metaConnections.connectionMethod,
        })
        .from(schema.metaConnections)
        .where(
          and(
            isNull(schema.metaConnections.deletedAt),
            isNull(schema.metaConnections.revokedAt),
            // token_expires_at is NOT NULL and within [now, now + 7d]
            lt(schema.metaConnections.tokenExpiresAt, horizon),
            gt(schema.metaConnections.tokenExpiresAt, now),
          ),
        );
    });

    if (soonExpiring.length === 0) {
      return { warned: 0, scanned_at: now.toISOString() };
    }

    // Per-connection: has a warning for this connection fired in the
    // last 24h? Cheap audit-log exists check keyed by connection_id.
    const twentyFourHoursAgo = sql`now() - interval '24 hours'`;
    let warned = 0;
    for (const row of soonExpiring) {
      const recent = await step.run(`recent-warning-${row.id}`, async () => {
        const existing = await db
          .select({ id: schema.auditLogs.id })
          .from(schema.auditLogs)
          .where(
            and(
              sql`${schema.auditLogs.eventType} = 'meta_token_expiry_warned'`,
              sql`${schema.auditLogs.createdAt} > ${twentyFourHoursAgo}`,
              sql`${schema.auditLogs.eventData}->>'connection_id' = ${row.id}`,
            ),
          )
          .limit(1);
        return existing.length > 0;
      });
      if (recent) continue;

      const raw = row.tokenExpiresAt as unknown;
      let expiresAt: Date | null = null;
      if (raw instanceof Date) {
        expiresAt = raw;
      } else if (typeof raw === 'string') {
        const parsed = new Date(raw);
        if (!Number.isNaN(parsed.getTime())) expiresAt = parsed;
      }
      if (!expiresAt) continue;
      const daysLeft = Math.max(
        0,
        Math.ceil((expiresAt.getTime() - now.getTime()) / (24 * 60 * 60 * 1000)),
      );
      await step.run(`notify-${row.id}`, async () => {
        try {
          await inngest.send({
            name: 'telegram/notify.requested',
            data: {
              userId: row.userId,
              message: `Your Meta connection expires in ${daysLeft} day${daysLeft === 1 ? '' : 's'} — please reconnect at https://app.ads-bot.com/settings/connections?tab=meta before it stops working.`,
            },
          });
        } catch {
          // Non-fatal; next cron tick will try again.
        }
        await logAuditEvent({
          userId: row.userId,
          eventType: 'meta_token_expiry_warned',
          eventData: {
            connection_id: row.id,
            connection_method: row.connectionMethod,
            token_expires_at: expiresAt.toISOString(),
            days_left: daysLeft,
          },
        });
      });
      warned++;
    }

    return { warned, scanned_at: now.toISOString(), total_candidates: soonExpiring.length };
  },
);
