import { and, eq, isNull } from 'drizzle-orm';
import { NextResponse, type NextRequest } from 'next/server';
import { getDb, logAuditEvent, schema } from '@mbb/db';
import { inngest } from '@mbb/jobs';
import { MetaSignedRequestError, parseMetaSignedRequest } from '@/lib/meta/signed-request';

/**
 * Polish-31.0.83: Meta Deauthorize Callback URL.
 *
 * When a user revokes our app in Meta Business Settings, Meta POSTs
 * here with a `signed_request` form field. We verify the HMAC-SHA256
 * signature with META_APP_SECRET, parse out the Meta user_id, mark
 * every matching meta_connections row revoked, and notify the user
 * via Telegram when possible.
 *
 * Meta requires a fast 200 OK — we don't do slow work here (Telegram
 * notification is queued via Inngest).
 *
 * Never logs the raw token or signed_request payload.
 */

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function POST(req: NextRequest): Promise<NextResponse> {
  const appSecret = process.env['META_APP_SECRET'];
  if (!appSecret) {
    // Can't verify signature without the secret — refuse quietly so
    // an attacker can't infer config state, but 200 so Meta doesn't
    // retry forever.
    return new NextResponse(null, { status: 200 });
  }

  let signedRequest: string | null = null;
  try {
    const form = await req.formData();
    const raw = form.get('signed_request');
    signedRequest = typeof raw === 'string' ? raw : null;
  } catch {
    signedRequest = null;
  }

  if (!signedRequest) {
    // Malformed body — 200 so Meta doesn't retry; log for admin audit.
    await logAuditEvent({
      userId: null,
      eventType: 'meta_deauthorize_webhook_malformed',
      eventData: { reason: 'missing_signed_request' },
    });
    return new NextResponse(null, { status: 200 });
  }

  let metaUserId: string;
  try {
    const payload = parseMetaSignedRequest(signedRequest, appSecret);
    metaUserId = payload.user_id;
  } catch (err) {
    const code = err instanceof MetaSignedRequestError ? err.code : 'unknown';
    await logAuditEvent({
      userId: null,
      eventType: 'meta_deauthorize_webhook_bad_signature',
      eventData: { code },
    });
    return new NextResponse(null, { status: 200 });
  }

  const db = getDb();
  const now = new Date();

  // Match any active connection whose system_user_id OR fb_user_id
  // matches the revoking Meta user.
  const matches = await db.query.metaConnections.findMany({
    where: and(isNull(schema.metaConnections.deletedAt), isNull(schema.metaConnections.revokedAt)),
    columns: {
      id: true,
      userId: true,
      systemUserId: true,
      fbUserId: true,
    },
  });
  const affected = matches.filter(
    (m) => m.systemUserId === metaUserId || m.fbUserId === metaUserId,
  );

  for (const row of affected) {
    await db
      .update(schema.metaConnections)
      .set({
        revokedAt: now,
        revokeReason: 'meta_deauthorize_webhook',
        status: 'revoked',
      })
      .where(eq(schema.metaConnections.id, row.id));

    await logAuditEvent({
      userId: row.userId,
      eventType: 'meta_connection_revoked',
      eventData: {
        source: 'meta_deauthorize_webhook',
        connection_id: row.id,
        meta_user_id: metaUserId,
      },
    });

    // Fire a best-effort Telegram notification. The notifier is
    // responsible for silently no-op'ing when Telegram is not
    // linked for this user.
    try {
      await inngest.send({
        name: 'telegram/notify.requested',
        data: {
          userId: row.userId,
          message:
            'Your Meta connection was revoked from Business Settings. Reconnect in Ads Bot to resume automation.',
        },
      });
    } catch {
      // Non-fatal — Meta still gets its 200.
    }
  }

  return new NextResponse(null, { status: 200 });
}
