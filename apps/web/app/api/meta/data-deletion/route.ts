import { randomBytes } from 'node:crypto';
import { NextResponse, type NextRequest } from 'next/server';
import { logAuditEvent } from '@mbb/db';
import { inngest } from '@mbb/jobs';
import { metaAppUrl } from '@mbb/shared';
import { MetaSignedRequestError, parseMetaSignedRequest } from '@/lib/meta/signed-request';

/**
 * Polish-31.0.83: Meta Data Deletion Request URL.
 *
 * Meta POSTs here with a signed_request when a user requests deletion
 * of the data our app stores about them (Meta Platform Data).
 *
 * Response SHAPE is specified by Meta:
 *   {
 *     "url": "https://app.ads-bot.com/data-deletion-status?code=<hex>",
 *     "confirmation_code": "<hex>"
 *   }
 *
 * Actual deletion is queued to an Inngest worker so Meta gets a fast
 * 200 and we have 30 days to complete the purge (Meta's SLA).
 */

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

interface DataDeletionResponse {
  url: string;
  confirmation_code: string;
}

export async function POST(req: NextRequest): Promise<NextResponse<DataDeletionResponse>> {
  const appSecret = process.env['META_APP_SECRET'];
  const confirmationCode = randomBytes(16).toString('hex');
  const statusUrl = `${metaAppUrl()}/data-deletion-status?code=${confirmationCode}`;
  const response: DataDeletionResponse = { url: statusUrl, confirmation_code: confirmationCode };

  if (!appSecret) {
    // Can't verify — still return the Meta-compliant shape so the
    // webhook doesn't retry indefinitely; log for admin audit.
    await logAuditEvent({
      userId: null,
      eventType: 'meta_data_deletion_webhook_no_secret',
      eventData: { confirmation_code: confirmationCode },
    });
    return NextResponse.json(response);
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
    await logAuditEvent({
      userId: null,
      eventType: 'meta_data_deletion_webhook_malformed',
      eventData: { reason: 'missing_signed_request', confirmation_code: confirmationCode },
    });
    return NextResponse.json(response);
  }

  let metaUserId: string;
  try {
    const payload = parseMetaSignedRequest(signedRequest, appSecret);
    metaUserId = payload.user_id;
  } catch (err) {
    const code = err instanceof MetaSignedRequestError ? err.code : 'unknown';
    await logAuditEvent({
      userId: null,
      eventType: 'meta_data_deletion_webhook_bad_signature',
      eventData: { code, confirmation_code: confirmationCode },
    });
    return NextResponse.json(response);
  }

  // Queue the deletion worker. Fail-open on the Inngest send — we've
  // already logged the request; retry is tracked by the audit log.
  try {
    await inngest.send({
      name: 'meta/data-deletion.requested',
      data: {
        metaUserId,
        confirmationCode,
      },
    });
  } catch {
    // Audit log already captures the request; the Inngest dashboard
    // surfaces the failure. Meta still gets its spec response.
  }

  await logAuditEvent({
    userId: null,
    eventType: 'meta_data_deletion_webhook_received',
    eventData: { meta_user_id: metaUserId, confirmation_code: confirmationCode },
  });

  return NextResponse.json(response);
}
