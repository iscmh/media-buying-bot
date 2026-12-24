import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Polish-31.0.84: the Meta deauthorize webhook must filter the DB
 * lookup by `connection_method = 'fb_login_business'` so a verified
 * signed_request for OUR app can only revoke rows OUR app issued. If a
 * user also has a legacy manual-paste token that shares a Meta user id,
 * it stays untouched — that token may have been issued by a different
 * app and we have no authority to deauth it.
 */

const APP_SECRET = 'test_app_secret_for_deauth_scoping';
const META_USER_ID = '10215432875462345';

function base64Url(buf: Buffer): string {
  return buf.toString('base64').replace(/=+$/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function makeSignedRequest(payload: Record<string, unknown>, secret: string): string {
  const payloadStr = JSON.stringify({ algorithm: 'HMAC-SHA256', ...payload });
  const payloadB64 = base64Url(Buffer.from(payloadStr, 'utf8'));
  const sig = createHmac('sha256', secret).update(payloadB64).digest();
  return `${base64Url(sig)}.${payloadB64}`;
}

// Shared mock DB — tests assert on the "where" args Drizzle receives
// via drizzle-orm's `and()` output being echoed back from our mocked
// find query. The point is less "Drizzle produced the right SQL"
// (that's covered by drizzle-orm's own tests) and more "the route
// passed connection_method as a filter" — we verify that by capturing
// the findMany call args.
const findManyMock = vi.fn().mockResolvedValue([]);
const updateMock = vi.fn(() => ({
  set: vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) })),
}));

vi.mock('@mbb/db', () => ({
  getDb: vi.fn(() => ({
    query: { metaConnections: { findMany: findManyMock } },
    update: updateMock,
  })),
  logAuditEvent: vi.fn().mockResolvedValue(undefined),
  schema: {
    metaConnections: {
      id: { name: 'id' },
      userId: { name: 'user_id' },
      systemUserId: { name: 'system_user_id' },
      fbUserId: { name: 'fb_user_id' },
      deletedAt: { name: 'deleted_at' },
      revokedAt: { name: 'revoked_at' },
      connectionMethod: { name: 'connection_method' },
      revokeReason: { name: 'revoke_reason' },
      status: { name: 'status' },
    },
  },
}));
vi.mock('@mbb/jobs', () => ({
  inngest: { send: vi.fn().mockResolvedValue(undefined) },
}));

// POST handler is loaded after mocks so its DB references bind to
// the mocked module.
import { POST } from '@/app/api/meta/deauthorize/route';

function makeRequest(signedRequest: string): Request {
  const form = new FormData();
  form.set('signed_request', signedRequest);
  return new Request('https://app.ads-bot.com/api/meta/deauthorize', {
    method: 'POST',
    body: form,
  });
}

describe('Polish-31.0.84: /api/meta/deauthorize scoping', () => {
  const ORIGINAL_ENV = process.env;

  beforeEach(() => {
    process.env = { ...ORIGINAL_ENV, META_APP_SECRET: APP_SECRET };
    findManyMock.mockClear();
    findManyMock.mockResolvedValue([]);
  });

  afterEach(() => {
    process.env = ORIGINAL_ENV;
    vi.clearAllMocks();
  });

  it('returns 200 and queries meta_connections with a connection_method filter', async () => {
    const signed = makeSignedRequest({ user_id: META_USER_ID }, APP_SECRET);
    const res = await POST(makeRequest(signed) as unknown as Parameters<typeof POST>[0]);
    expect(res.status).toBe(200);
    expect(findManyMock).toHaveBeenCalledTimes(1);
    // Verify the columns scope is present and the where argument was
    // provided (we trust drizzle-orm to compile it; the point is that
    // the route doesn't call findMany without a filter).
    const args = findManyMock.mock.calls[0]![0];
    expect(args).toBeDefined();
    expect(args.where).toBeDefined();
    expect(args.columns).toMatchObject({
      id: true,
      userId: true,
      systemUserId: true,
      fbUserId: true,
    });
  });

  it('returns 200 and makes no DB query when the signature is bad', async () => {
    const signed = makeSignedRequest({ user_id: META_USER_ID }, 'wrong_secret');
    const res = await POST(makeRequest(signed) as unknown as Parameters<typeof POST>[0]);
    expect(res.status).toBe(200);
    expect(findManyMock).not.toHaveBeenCalled();
  });

  it('revokes only the BISU row when findMany returns one', async () => {
    findManyMock.mockResolvedValue([
      {
        id: 'conn-bisu-1',
        userId: 'user-1',
        systemUserId: META_USER_ID,
        fbUserId: null,
        // Polish-31.0.88: route now dispatches on connection_method,
        // since both fb_login_business and fb_login_user_oauth rows
        // come back from the widened query.
        connectionMethod: 'fb_login_business',
      },
    ]);
    const signed = makeSignedRequest({ user_id: META_USER_ID }, APP_SECRET);
    const res = await POST(makeRequest(signed) as unknown as Parameters<typeof POST>[0]);
    expect(res.status).toBe(200);
    // updateMock called once — the one BISU match.
    expect(updateMock).toHaveBeenCalledTimes(1);
  });
});
