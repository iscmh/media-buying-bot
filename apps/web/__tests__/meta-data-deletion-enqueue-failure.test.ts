/**
 * Polish-31.0.85 (Issue 6 fix 2+3): webhook enqueue reliability.
 *
 * When Inngest `send()` fails on the initial POST:
 *   - we STILL return 200 to Meta (Meta requires it).
 *   - we insert a meta_deletion_requests row with
 *     enqueue_status='enqueue_failed'.
 *   - the metaDeletionRetry nightly cron picks these up.
 */
import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const APP_SECRET = 'test_app_secret_for_enqueue_failure';

function base64Url(buf: Buffer): string {
  return buf.toString('base64').replace(/=+$/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function makeSignedRequest(payload: Record<string, unknown>, secret: string): string {
  const payloadStr = JSON.stringify({ algorithm: 'HMAC-SHA256', ...payload });
  const payloadB64 = base64Url(Buffer.from(payloadStr, 'utf8'));
  const sig = createHmac('sha256', secret).update(payloadB64).digest();
  return `${base64Url(sig)}.${payloadB64}`;
}

const { findFirstMock, insertValuesMock, insertMock, updateSetMock, updateMock, inngestSendMock } =
  vi.hoisted(() => {
    const findFirstMock = vi.fn().mockResolvedValue(undefined);
    const insertValuesMock = vi.fn().mockResolvedValue(undefined);
    const insertMock = vi.fn(() => ({ values: insertValuesMock }));
    const updateSetMock = vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) }));
    const updateMock = vi.fn(() => ({ set: updateSetMock }));
    const inngestSendMock = vi.fn();
    return {
      findFirstMock,
      insertValuesMock,
      insertMock,
      updateSetMock,
      updateMock,
      inngestSendMock,
    };
  });

vi.mock('@mbb/db', () => ({
  getDb: vi.fn(() => ({
    query: {
      metaDeletionRequests: { findFirst: findFirstMock },
    },
    insert: insertMock,
    update: updateMock,
  })),
  logAuditEvent: vi.fn().mockResolvedValue(undefined),
  schema: {
    metaDeletionRequests: {
      confirmationCode: {},
      signedRequestHash: {},
    },
  },
}));

vi.mock('@mbb/jobs', () => ({
  inngest: { send: inngestSendMock },
}));

import { POST } from '@/app/api/meta/data-deletion/route';

function makeRequest(signedRequest: string): Request {
  const form = new FormData();
  form.set('signed_request', signedRequest);
  return new Request('https://app.ads-bot.com/api/meta/data-deletion', {
    method: 'POST',
    body: form,
  });
}

describe('Polish-31.0.85: /api/meta/data-deletion on Inngest failure', () => {
  beforeEach(() => {
    process.env['META_APP_SECRET'] = APP_SECRET;
    findFirstMock.mockReset();
    findFirstMock.mockResolvedValue(undefined);
    insertValuesMock.mockClear();
    insertValuesMock.mockResolvedValue(undefined);
    updateSetMock.mockClear();
    inngestSendMock.mockReset();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('returns 200 with tracking row enqueue_status=enqueue_failed when inngest.send throws', async () => {
    inngestSendMock.mockRejectedValueOnce(new Error('inngest down'));
    const signed = makeSignedRequest({ user_id: 'fbuser-xyz' }, APP_SECRET);
    const res = await POST(makeRequest(signed) as unknown as Parameters<typeof POST>[0]);

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.confirmation_code).toMatch(/^[0-9a-f]{32}$/);
    // Row was inserted with pending status.
    expect(insertValuesMock).toHaveBeenCalled();
    const inserted = (
      insertValuesMock.mock.calls[0] as unknown as [Record<string, unknown>] | undefined
    )?.[0];
    expect(inserted).toBeDefined();
    expect(inserted?.enqueueStatus).toBe('pending');
    // Row was then updated to enqueue_failed after the failed send.
    expect(updateSetMock).toHaveBeenCalled();
    const patch = (
      updateSetMock.mock.calls[0] as unknown as [Record<string, unknown>] | undefined
    )?.[0];
    expect(patch).toBeDefined();
    expect(patch?.enqueueStatus).toBe('enqueue_failed');
    expect(patch?.enqueueAttempts).toBe(1);
  });
});
