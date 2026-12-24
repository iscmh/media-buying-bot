/**
 * Polish-31.0.85 (Issue 4): /api/meta/disconnect clears stored
 * credentials, not just the revoke bookkeeping.
 *
 * Pre-0.85 the row kept access_token_encrypted + refresh_token_encrypted
 * + pages populated even after disconnect. 0.85 nulls them while
 * preserving fb_user_id / system_user_id / client_business_id /
 * business_manager_id so a later Meta data-deletion webhook can still
 * correlate the request.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { updateSetMock, updateMock, findFirstMock, authGetUserMock } = vi.hoisted(() => {
  const updateSetMock = vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) }));
  const updateMock = vi.fn(() => ({ set: updateSetMock }));
  const findFirstMock = vi.fn();
  const authGetUserMock = vi.fn().mockResolvedValue({ data: { user: { id: 'user-1' } } });
  return { updateSetMock, updateMock, findFirstMock, authGetUserMock };
});

vi.mock('@mbb/db', () => ({
  getDb: vi.fn(() => ({
    query: { metaConnections: { findFirst: findFirstMock } },
    update: updateMock,
  })),
  decryptSecret: vi.fn().mockResolvedValue('plain-token'),
  logAuditEvent: vi.fn().mockResolvedValue(undefined),
  schema: {
    metaConnections: {
      id: {},
      userId: {},
      deletedAt: {},
      revokedAt: {},
    },
  },
}));

vi.mock('@mbb/jobs', () => ({
  inngest: { send: vi.fn().mockResolvedValue(undefined) },
}));

vi.mock('@/lib/supabase/server', () => ({
  getSupabaseServerClient: vi.fn(async () => ({
    auth: { getUser: authGetUserMock },
  })),
}));

// Avoid network calls to Meta during the test.
const fetchMock = vi.fn().mockResolvedValue({
  status: 200,
  json: async () => ({ success: true }),
});
vi.stubGlobal('fetch', fetchMock);

import { POST } from '@/app/api/meta/disconnect/route';

describe('Polish-31.0.85: /api/meta/disconnect clears credentials', () => {
  beforeEach(() => {
    process.env['META_APP_SECRET'] = 'test_secret';
    findFirstMock.mockReset();
    updateMock.mockClear();
    updateSetMock.mockClear();
    fetchMock.mockClear();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('nulls access_token_encrypted, refresh_token_encrypted, pages, ad_accounts_json', async () => {
    findFirstMock.mockResolvedValueOnce({
      id: 'conn-1',
      accessTokenEncrypted: 'cipher',
      systemUserId: 'fbuser-1',
      fbUserId: 'fbuser-1',
      connectionMethod: 'fb_login_business',
    });

    const res = await POST();
    expect(res.status).toBe(200);

    // The update's `set({...})` argument is the first call to
    // updateSetMock. Inspect it.
    expect(updateSetMock).toHaveBeenCalled();
    const patch = (
      updateSetMock.mock.calls[0] as unknown as [Record<string, unknown>] | undefined
    )?.[0];
    expect(patch).toBeDefined();
    expect(patch?.accessTokenEncrypted).toBeNull();
    expect(patch?.refreshTokenEncrypted).toBeNull();
    expect(patch?.pages).toBeNull();
    expect(patch?.adAccountsJson).toBeNull();
    expect(patch?.revokeReason).toBe('user_disconnect');
    expect(patch?.status).toBe('revoked');
    expect(patch?.revokedAt).toBeInstanceOf(Date);
  });

  it('still clears local credentials even when Meta revocation call fails', async () => {
    findFirstMock.mockResolvedValueOnce({
      id: 'conn-2',
      accessTokenEncrypted: 'cipher',
      systemUserId: 'fbuser-2',
      fbUserId: null,
      connectionMethod: 'fb_login_business',
    });
    fetchMock.mockRejectedValueOnce(new Error('network down'));

    const res = await POST();
    expect(res.status).toBe(200);
    expect(updateSetMock).toHaveBeenCalled();
    const patch = (
      updateSetMock.mock.calls[0] as unknown as [Record<string, unknown>] | undefined
    )?.[0];
    expect(patch).toBeDefined();
    expect(patch?.accessTokenEncrypted).toBeNull();
  });
});
