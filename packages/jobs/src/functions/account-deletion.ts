import { createClient } from '@supabase/supabase-js';
import { eq } from 'drizzle-orm';
import { getDb, logAuditEvent, schema } from '@mbb/db';
import { inngest } from '../client';
import { logInngestFailure } from '../error-hook';

/**
 * Polish-31.0.97: user-initiated account deletion.
 *
 * Privacy policy claim:
 *   "Hard-delete within 30 days of account deletion."
 *
 * Trigger:  user clicks Delete Account at /settings/account → the
 *           server action emits `account/deletion.requested` with
 *           { userId, requestedAt }.
 *
 * Phases:
 *   1. SOFT:  revoke every Meta connection + stamp an audit event.
 *             Done immediately on event receipt. The launcher +
 *             poller fail closed on revoked connections (Polish-
 *             31.0.92/96 gates stay intact).
 *   2. GRACE: step.sleep for 30 days. If the user emails support
 *             during this window, the operator cancels the Inngest
 *             run and no further rows are touched.
 *   3. HARD:  cascade through every user-owned table in FK-safe
 *             order, then supabase.auth.admin.deleteUser.
 *
 * audit_logs rows: the users FK is ON DELETE SET NULL, so the
 * auth-user delete detaches them automatically. The monthly
 * audit-log-retention worker then redacts event_data at the
 * 12-month boundary.
 */

/**
 * Polish-31.0.98: exported separately from the Inngest-wrapped
 * `accountDeletion` so the behavioral test suite can drive it with a
 * mocked step runtime (sleep + run) and a mocked database. Keep the
 * handler's shape 1:1 with what Inngest invokes — adding a side
 * effect here without the test double still exercises the same code
 * path, but a step the mock does not implement will throw loudly.
 */
export async function accountDeletionHandler({
  event,
  step,
}: {
  event: { data: { userId?: string } };
  step: {
    run: <T>(name: string, fn: () => Promise<T> | T) => Promise<T>;
    sleep: (name: string, duration: string) => Promise<void>;
  };
}) {
  const userId = String(event.data.userId ?? '');
  if (!userId) {
    throw new Error('account/deletion.requested missing userId');
  }

  // Phase 1 — soft delete.
  await step.run('soft-delete-user-state', async () => {
    const db = getDb();
    await db
      .update(schema.metaConnections)
      .set({
        status: 'revoked',
        revokedAt: new Date(),
        revokeReason: 'account_deletion_requested',
        accessTokenEncrypted: null,
      })
      .where(eq(schema.metaConnections.userId, userId));

    await logAuditEvent({
      userId,
      eventType: 'account_deletion_soft_phase_complete',
      eventData: {
        phase: 'soft',
        hard_delete_eta: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
      },
    });
    return { ok: true };
  });

  // Phase 2 — 30-day grace window.
  await step.sleep('grace-window', '30d');

  // Phase 3 — hard delete, FK-safe order.
  const counts = await step.run('hard-delete-user-rows', async () => {
    const db = getDb();
    const c: Record<string, number> = {};

    return db.transaction(async (tx) => {
      const perfLogs = await tx
        .delete(schema.performanceLogs)
        .where(eq(schema.performanceLogs.userId, userId))
        .returning({ id: schema.performanceLogs.id });
      c.performance_logs = perfLogs.length;

      const launchedAds = await tx
        .delete(schema.launchedAds)
        .where(eq(schema.launchedAds.userId, userId))
        .returning({ id: schema.launchedAds.id });
      c.launched_ads = launchedAds.length;

      const pending = await tx
        .delete(schema.pendingApprovals)
        .where(eq(schema.pendingApprovals.userId, userId))
        .returning({ id: schema.pendingApprovals.id });
      c.pending_approvals = pending.length;

      const creatives = await tx
        .delete(schema.generatedCreatives)
        .where(eq(schema.generatedCreatives.userId, userId))
        .returning({ id: schema.generatedCreatives.id });
      c.generated_creatives = creatives.length;

      const jobs = await tx
        .delete(schema.generationJobs)
        .where(eq(schema.generationJobs.userId, userId))
        .returning({ id: schema.generationJobs.id });
      c.generation_jobs = jobs.length;

      const concepts = await tx
        .delete(schema.concepts)
        .where(eq(schema.concepts.userId, userId))
        .returning({ id: schema.concepts.id });
      c.concepts = concepts.length;

      const aiConns = await tx
        .delete(schema.aiProviderConnections)
        .where(eq(schema.aiProviderConnections.userId, userId))
        .returning({ id: schema.aiProviderConnections.id });
      c.ai_provider_connections = aiConns.length;

      const toolConns = await tx
        .delete(schema.toolConnections)
        .where(eq(schema.toolConnections.userId, userId))
        .returning({ id: schema.toolConnections.id });
      c.tool_connections = toolConns.length;

      const tgConns = await tx
        .delete(schema.telegramConnections)
        .where(eq(schema.telegramConnections.userId, userId))
        .returning({ id: schema.telegramConnections.id });
      c.telegram_connections = tgConns.length;

      const metaConns = await tx
        .delete(schema.metaConnections)
        .where(eq(schema.metaConnections.userId, userId))
        .returning({ id: schema.metaConnections.id });
      c.meta_connections = metaConns.length;

      const settings = await tx
        .delete(schema.userSettings)
        .where(eq(schema.userSettings.userId, userId))
        .returning({ userId: schema.userSettings.userId });
      c.user_settings = settings.length;

      return c;
    });
  });

  // Phase 4 — Supabase Auth user.
  await step.run('delete-supabase-auth-user', async () => {
    const url = process.env['NEXT_PUBLIC_SUPABASE_URL'];
    const serviceKey = process.env['SUPABASE_SERVICE_ROLE_KEY'];
    if (!url || !serviceKey) {
      throw new Error(
        'NEXT_PUBLIC_SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY missing in account-deletion worker',
      );
    }
    const supabase = createClient(url, serviceKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { error } = await supabase.auth.admin.deleteUser(userId);
    if (error) {
      throw new Error(`supabase.auth.admin.deleteUser failed: ${error.message}`);
    }
    return { ok: true };
  });

  // Final audit event with userId=null (the user row no longer
  // exists). We stash the original id in details so operators can
  // still match a user's deletion request to this record.
  await logAuditEvent({
    userId: null,
    eventType: 'account_deletion_hard_phase_complete',
    eventData: {
      deleted_user_id: userId,
      completed_at: new Date().toISOString(),
      table_counts: counts,
    },
  });

  return { ok: true, userId, counts };
}

export const accountDeletion = inngest.createFunction(
  {
    id: 'account-deletion',
    name: 'User-initiated account deletion (30d grace + hard delete)',
    onFailure: logInngestFailure,
    idempotency: 'event.data.userId',
  },
  { event: 'account/deletion.requested' },
  accountDeletionHandler,
);
