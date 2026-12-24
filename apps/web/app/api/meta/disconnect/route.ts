import { and, eq, isNull } from 'drizzle-orm';
import { NextResponse } from 'next/server';
import { decryptSecret, getDb, logAuditEvent, schema } from '@mbb/db';
import { inngest } from '@mbb/jobs';
import { metaGraphBase } from '@mbb/shared';
import { appsecretProof } from '@/lib/meta/signed-request';
import { getSupabaseServerClient } from '@/lib/supabase/server';

/**
 * Polish-31.0.83: operator-initiated disconnect.
 * Polish-31.0.85 revision (Issue 4): CLEAR stored tokens on disconnect
 * instead of just marking revoked. Previously the row kept
 * access_token_encrypted + refresh_token_encrypted + pages populated,
 * which left live credentials sitting at rest on a row the operator
 * thought was gone. Identity fields (fb_user_id, system_user_id,
 * client_business_id, business_manager_id) are preserved so a later
 * Meta data-deletion webhook can still find and purge this row.
 *
 * Also fires meta/connection.revoked so any in-flight Inngest workers
 * can bail early instead of running against a disconnected token.
 *
 * Only call Meta's permission-revoke endpoint when the token is ours
 * (connection_method = 'fb_login_business') so we scope appsecret_proof
 * correctly — a legacy manual-paste token may belong to a different
 * Meta app and sending our app secret as the HMAC key would invalidate
 * the proof. Meta failures NEVER block the local clear.
 */

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function POST(): Promise<NextResponse> {
  const supabase = await getSupabaseServerClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.json({ ok: false, error: 'unauthenticated' }, { status: 401 });
  }

  const db = getDb();
  const conn = await db.query.metaConnections.findFirst({
    where: and(
      eq(schema.metaConnections.userId, user.id),
      isNull(schema.metaConnections.deletedAt),
      isNull(schema.metaConnections.revokedAt),
    ),
    columns: {
      id: true,
      accessTokenEncrypted: true,
      systemUserId: true,
      fbUserId: true,
      connectionMethod: true,
    },
  });
  if (!conn) {
    return NextResponse.json({ ok: true, alreadyDisconnected: true });
  }

  const appSecret = process.env['META_APP_SECRET'];
  const metaUserId = conn.systemUserId ?? conn.fbUserId ?? null;
  const isBISU = conn.connectionMethod === 'fb_login_business';

  // Best-effort revoke on Meta's side. Non-blocking. Scope
  // appsecret_proof to BISU tokens only — a manual-paste token's
  // originating app secret is unknowable.
  let metaRevokeStatus: number | null = null;
  let metaRevokeBody: unknown = null;
  if (metaUserId && conn.accessTokenEncrypted) {
    try {
      const token = await decryptSecret(conn.accessTokenEncrypted);
      const url = new URL(`${metaGraphBase()}/${metaUserId}/permissions`);
      url.searchParams.set('access_token', token);
      if (isBISU && appSecret) {
        url.searchParams.set('appsecret_proof', appsecretProof(token, appSecret));
      }
      const res = await fetch(url.toString(), { method: 'DELETE', cache: 'no-store' });
      metaRevokeStatus = res.status;
      metaRevokeBody = await res.json().catch(() => null);
    } catch {
      // Swallow — we always clear the local row.
    }
  }

  // Polish-31.0.85: Issue 4 — hard-clear stored credentials. Identity
  // (fb_user_id, system_user_id, client_business_id, business_manager_id)
  // stays, so a later Meta data-deletion webhook can correlate this
  // user's deauth event with the right history.
  await db
    .update(schema.metaConnections)
    .set({
      accessTokenEncrypted: null,
      refreshTokenEncrypted: null,
      pages: null,
      adAccountsJson: null,
      revokedAt: new Date(),
      revokeReason: 'user_disconnect',
      status: 'revoked',
    })
    .where(eq(schema.metaConnections.id, conn.id));

  // Notify any in-flight workers so they bail instead of trying to use
  // the now-cleared credentials. Workers already short-circuit on
  // revoked_at IS NOT NULL at the top of their load-context step.
  try {
    await inngest.send({
      name: 'meta/connection.revoked',
      data: { connectionId: conn.id, userId: user.id, source: 'user_disconnect' },
    });
  } catch {
    // Non-fatal — DB row is the source of truth; workers re-check it.
  }

  await logAuditEvent({
    userId: user.id,
    eventType: 'meta_connection_revoked',
    eventData: {
      source: 'user_disconnect',
      connection_id: conn.id,
      meta_revoke_http_status: metaRevokeStatus,
      meta_revoke_body: metaRevokeBody,
      credentials_cleared: true,
    },
  });

  return NextResponse.json({ ok: true });
}
