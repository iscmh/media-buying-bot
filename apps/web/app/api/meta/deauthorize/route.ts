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

  // Polish-31.0.84: filter by connection_method='fb_login_business' so
  // this webhook (which verifies with OUR app secret) can only revoke
  // rows our app actually issued. A legacy manually-pasted token that
  // happens to share a Meta user id with a BISU row stays untouched —
  // we don't have authority to deauth tokens issued by another app.
  const matches = await db.query.metaConnections.findMany({
    where: and(
      isNull(schema.metaConnections.deletedAt),
      isNull(schema.metaConnections.revokedAt),
      eq(schema.metaConnections.connectionMethod, 'fb_login_business'),
    ),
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

  // Operator visibility: no matches = legitimate webhook for a user that
  // never had a BISU row (or already revoked one). >1 matches = the same
  // Meta user had multiple active BISU connections (shouldn't normally
  // happen — surface as audit so an operator can look).
  if (affected.length === 0) {
    await logAuditEvent({
      userId: null,
      eventType: 'meta_deauthorize_webhook_no_match',
      eventData: {
        meta_user_id: metaUserId,
        reason: 'no_active_fb_login_business_row',
      },
    });
  } else if (affected.length > 1) {
    await logAuditEvent({
      userId: null,
      eventType: 'meta_deauthorize_webhook_multi_match',
      eventData: {
        meta_user_id: metaUserId,
        connection_ids: affected.map((m) => m.id),
      },
    });
  }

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
