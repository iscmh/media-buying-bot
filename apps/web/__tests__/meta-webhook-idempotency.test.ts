/**
 * Polish-31.0.85 (Issue 6 fix 2): duplicate webhook deliveries from
 * Meta return the SAME confirmation_code.
 *
 * Meta retries any webhook that doesn't 200 fast enough. Without
 * idempotency keyed on sha256(signed_request) we would create two
 * tracking rows for the same request, each with its own code, and
 * both would race the worker — producing confusing status-page
 * reads.
 */
import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const APP_SECRET = 'test_app_secret_for_idempotency';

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
    const findFirstMock = vi.fn();
    const insertValuesMock = vi.fn().mockResolvedValue(undefined);
    const insertMock = vi.fn(() => ({ values: insertValuesMock }));
    const updateSetMock = vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) }));
    const updateMock = vi.fn(() => ({ set: updateSetMock }));
    const inngestSendMock = vi.fn().mockResolvedValue(undefined);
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

describe('Polish-31.0.85: /api/meta/data-deletion idempotency', () => {
  beforeEach(() => {
    process.env['META_APP_SECRET'] = APP_SECRET;
    findFirstMock.mockReset();
    insertValuesMock.mockClear();
    insertMock.mockClear();
    updateSetMock.mockClear();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('returns the same confirmation_code on a repeated signed_request', async () => {
    const signed = makeSignedRequest({ user_id: 'fbuser-dup' }, APP_SECRET);
    // First call: no existing row.
    findFirstMock.mockResolvedValueOnce(undefined);
    const first = await POST(makeRequest(signed) as unknown as Parameters<typeof POST>[0]);
    expect(first.status).toBe(200);
    const firstBody = await first.json();
    const firstCode = firstBody.confirmation_code;
    expect(firstCode).toMatch(/^[0-9a-f]{32}$/);

    // Insert was called with the first code and a signed_request_hash.
    expect(insertValuesMock).toHaveBeenCalledTimes(1);
    const stored = (
      insertValuesMock.mock.calls[0] as unknown as [Record<string, unknown>] | undefined
    )?.[0];
    expect(stored).toBeDefined();
    expect(stored?.confirmationCode).toBe(firstCode);
    expect(stored?.signedRequestHash).toMatch(/^[0-9a-f]{64}$/);

    // Second call: findFirst returns the row persisted on the first.
    findFirstMock.mockResolvedValueOnce({ confirmationCode: firstCode });
    const second = await POST(makeRequest(signed) as unknown as Parameters<typeof POST>[0]);
    expect(second.status).toBe(200);
    const secondBody = await second.json();
    expect(secondBody.confirmation_code).toBe(firstCode);

    // Insert was NOT called a second time.
    expect(insertValuesMock).toHaveBeenCalledTimes(1);
  });
});
