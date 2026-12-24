import { createHash, randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { NextResponse, type NextRequest } from 'next/server';
import { getDb, logAuditEvent, schema } from '@mbb/db';
import { inngest } from '@mbb/jobs';
import { metaAppUrl } from '@mbb/shared';
import { MetaSignedRequestError, parseMetaSignedRequest } from '@/lib/meta/signed-request';
import { sanitizeException } from '@/lib/meta/sanitize-response';

/**
 * Polish-31.0.83 → Polish-31.0.85: Meta Data Deletion Request URL.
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
 * Polish-31.0.85 (Issue 6):
 *   - A row in `meta_deletion_requests` is written BEFORE the Inngest
 *     enqueue, with signed_request_hash = sha256(raw signed_request).
 *   - Duplicate deliveries of the same signed_request hit the unique
 *     index and return the SAME confirmation_code + url — Meta's
 *     retries no longer produce ghost "received-never-processed" rows.
 *   - On enqueue failure we still return 200 (Meta requires it) and
 *     mark enqueue_status='enqueue_failed' for the retry cron to
 *     pick up.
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

function hashSignedRequest(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
}

export async function POST(req: NextRequest): Promise<NextResponse<DataDeletionResponse>> {
  const appSecret = process.env['META_APP_SECRET'];
  const newCode = randomBytes(16).toString('hex');
  const statusUrlFor = (code: string): string =>
    `${metaAppUrl()}/data-deletion-status?code=${code}`;

  if (!appSecret) {
    // Can't verify — still return the Meta-compliant shape so the
    // webhook doesn't retry indefinitely; log for admin audit.
    await logAuditEvent({
      userId: null,
      eventType: 'meta_data_deletion_webhook_no_secret',
      eventData: { confirmation_code: newCode },
    });
    return NextResponse.json({ url: statusUrlFor(newCode), confirmation_code: newCode });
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
      eventData: { reason: 'missing_signed_request', confirmation_code: newCode },
    });
    return NextResponse.json({ url: statusUrlFor(newCode), confirmation_code: newCode });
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
      eventData: { code, confirmation_code: newCode },
    });
    return NextResponse.json({ url: statusUrlFor(newCode), confirmation_code: newCode });
  }

  const db = getDb();
  const signedHash = hashSignedRequest(signedRequest);

  // Polish-31.0.85 (Issue 6 fix 2): idempotency. If this signed_request
  // has already been received, return the SAME confirmation code we
  // issued the first time. Meta commonly retries webhooks; without
  // this, a retry would create a second row with a second code, and
  // both would race the Inngest worker.
  const existing = await db.query.metaDeletionRequests.findFirst({
    where: eq(schema.metaDeletionRequests.signedRequestHash, signedHash),
    columns: { confirmationCode: true },
  });
  if (existing) {
    return NextResponse.json({
      url: statusUrlFor(existing.confirmationCode),
      confirmation_code: existing.confirmationCode,
    });
  }

  // New request — insert the tracking row first, then try to enqueue.
  try {
    await db.insert(schema.metaDeletionRequests).values({
      confirmationCode: newCode,
      metaUserId,
      signedRequestHash: signedHash,
      enqueueStatus: 'pending',
      enqueueAttempts: 0,
    });
  } catch (err) {
    // Unique index race: a concurrent duplicate just wrote. Re-read.
    const raced = await db.query.metaDeletionRequests.findFirst({
      where: eq(schema.metaDeletionRequests.signedRequestHash, signedHash),
      columns: { confirmationCode: true },
    });
    if (raced) {
      return NextResponse.json({
        url: statusUrlFor(raced.confirmationCode),
        confirmation_code: raced.confirmationCode,
      });
    }
    await logAuditEvent({
      userId: null,
      eventType: 'meta_data_deletion_webhook_insert_failed',
      eventData: {
        confirmation_code: newCode,
        error: sanitizeException(err),
      },
    });
    // Still return 200 to Meta per spec.
    return NextResponse.json({ url: statusUrlFor(newCode), confirmation_code: newCode });
  }

  // Try to enqueue the worker. Record success/failure on the row.
  let enqueueStatus: 'enqueued' | 'enqueue_failed' = 'enqueued';
  let enqueueError: string | undefined;
  try {
    await inngest.send({
      name: 'meta/data-deletion.requested',
      data: { metaUserId, confirmationCode: newCode },
    });
  } catch (err) {
    enqueueStatus = 'enqueue_failed';
    enqueueError = sanitizeException(err);
  }

  await db
    .update(schema.metaDeletionRequests)
    .set({
      enqueueStatus,
      enqueueAttempts: 1,
      lastAttemptAt: new Date(),
      notes: enqueueError ? `initial enqueue failed: ${enqueueError}` : undefined,
    })
    .where(eq(schema.metaDeletionRequests.confirmationCode, newCode));

  await logAuditEvent({
    userId: null,
    eventType: 'meta_data_deletion_webhook_received',
    eventData: {
      meta_user_id: metaUserId,
      confirmation_code: newCode,
      enqueue_status: enqueueStatus,
    },
  });

  return NextResponse.json({ url: statusUrlFor(newCode), confirmation_code: newCode });
}
