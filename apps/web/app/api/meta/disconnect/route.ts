import { and, eq, isNull } from 'drizzle-orm';
import { NextResponse } from 'next/server';
import { decryptSecret, getDb, logAuditEvent, schema } from '@mbb/db';
import { metaGraphBase } from '@mbb/shared';
import { appsecretProof } from '@/lib/meta/signed-request';
import { getSupabaseServerClient } from '@/lib/supabase/server';

/**
 * Polish-31.0.83: operator-initiated disconnect.
 *
 * Called from the Settings UI "Disconnect" button. Best-effort revokes
 * the token on Meta's side with DELETE /{user_id}/permissions, then
 * marks the row revoked locally regardless of Meta's response — so an
 * expired or already-revoked token on Meta's side still clears the
 * local state.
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
    },
  });
  if (!conn) {
    return NextResponse.json({ ok: true, alreadyDisconnected: true });
  }

  const appSecret = process.env['META_APP_SECRET'];
  const metaUserId = conn.systemUserId ?? conn.fbUserId ?? null;

  // Best-effort revoke on Meta's side. Non-blocking.
  let metaRevokeStatus: number | null = null;
  if (appSecret && metaUserId && conn.accessTokenEncrypted) {
    try {
      const token = await decryptSecret(conn.accessTokenEncrypted);
      const url = new URL(`${metaGraphBase()}/${metaUserId}/permissions`);
      url.searchParams.set('access_token', token);
      url.searchParams.set('appsecret_proof', appsecretProof(token, appSecret));
      const res = await fetch(url.toString(), { method: 'DELETE', cache: 'no-store' });
      metaRevokeStatus = res.status;
    } catch {
      // Swallow — we always clear the local row.
    }
  }

  await db
    .update(schema.metaConnections)
    .set({
      revokedAt: new Date(),
      revokeReason: 'user_disconnect',
      status: 'revoked',
    })
    .where(eq(schema.metaConnections.id, conn.id));

  await logAuditEvent({
    userId: user.id,
    eventType: 'meta_connection_revoked',
    eventData: {
      source: 'user_disconnect',
      connection_id: conn.id,
      meta_revoke_http_status: metaRevokeStatus,
    },
  });

  return NextResponse.json({ ok: true });
}
