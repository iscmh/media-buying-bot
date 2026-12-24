import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@mbb/db', () => ({
  logMetaApiCall: vi.fn().mockResolvedValue(undefined),
  logAuditEvent: vi.fn().mockResolvedValue(undefined),
  checkSpendSafety: vi.fn().mockResolvedValue({ allow: true }),
  reserveRateLimitSlot: vi.fn().mockResolvedValue(null),
  recordRateLimitHit: vi.fn().mockResolvedValue(undefined),
  getDb: vi.fn(() => ({
    update: vi.fn(() => ({ set: vi.fn(() => ({ where: vi.fn(() => Promise.resolve([])) })) })),
  })),
  schema: {
    metaConnections: {
      userId: { name: 'user_id' },
      connectionMethod: { name: 'connection_method' },
      deletedAt: { name: 'deleted_at' },
      revokedAt: { name: 'revoked_at' },
    },
  },
}));

import { callMeta } from '../src/client';

/**
 * Polish-31.0.84: callMeta must append `appsecret_proof` ONLY when the
 * token was issued by our Meta app (connection_method ===
 * 'fb_login_business'). For legacy manually-pasted tokens — potentially
 * issued by a DIFFERENT Meta app — sending OUR appsecret as the HMAC
 * key would produce an invalid proof and break every call. Scope the
 * proof to tokens we actually issued.
 */

const APP_SECRET = 'test_app_secret_for_scope_tests';
const ACCESS_TOKEN = 'EAAG0wZCT8k3IBAEXAMPLE_TOKEN_SHAPE';

describe('Polish-31.0.84: appsecret_proof scoping', () => {
  const ORIGINAL_ENV = process.env;
  const expectedProof = createHmac('sha256', APP_SECRET).update(ACCESS_TOKEN).digest('hex');
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    process.env = { ...ORIGINAL_ENV, BOT_DRY_RUN: 'false', META_APP_SECRET: APP_SECRET };
    fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ id: 'ok' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    process.env = ORIGINAL_ENV;
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('appends appsecret_proof when connectionMethod === fb_login_business', async () => {
    await callMeta({
      userId: 'u1',
      endpoint: '/me',
      method: 'GET',
      accessToken: ACCESS_TOKEN,
      connectionMethod: 'fb_login_business',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const url = fetchMock.mock.calls[0]![0] as string;
    expect(url).toContain(`appsecret_proof=${expectedProof}`);
  });

  it('omits appsecret_proof when connectionMethod === manual_system_user_token', async () => {
    await callMeta({
      userId: 'u1',
      endpoint: '/me',
      method: 'GET',
      accessToken: ACCESS_TOKEN,
      connectionMethod: 'manual_system_user_token',
    });
    const url = fetchMock.mock.calls[0]![0] as string;
    expect(url).not.toContain('appsecret_proof=');
  });

  it('omits appsecret_proof when connectionMethod === manual_user_token', async () => {
    await callMeta({
      userId: 'u1',
      endpoint: '/me',
      method: 'GET',
      accessToken: ACCESS_TOKEN,
      connectionMethod: 'manual_user_token',
    });
    const url = fetchMock.mock.calls[0]![0] as string;
    expect(url).not.toContain('appsecret_proof=');
  });

  it('omits appsecret_proof when connectionMethod === byok (legacy)', async () => {
    await callMeta({
      userId: 'u1',
      endpoint: '/me',
      method: 'GET',
      accessToken: ACCESS_TOKEN,
      connectionMethod: 'byok',
    });
    const url = fetchMock.mock.calls[0]![0] as string;
    expect(url).not.toContain('appsecret_proof=');
  });

  it('omits appsecret_proof when connectionMethod is null (unknown origin)', async () => {
    await callMeta({
      userId: 'u1',
      endpoint: '/me',
      method: 'GET',
      accessToken: ACCESS_TOKEN,
      connectionMethod: null,
    });
    const url = fetchMock.mock.calls[0]![0] as string;
    expect(url).not.toContain('appsecret_proof=');
  });

  it('omits appsecret_proof when connectionMethod is not supplied at all', async () => {
    await callMeta({
      userId: 'u1',
      endpoint: '/me',
      method: 'GET',
      accessToken: ACCESS_TOKEN,
    });
    const url = fetchMock.mock.calls[0]![0] as string;
    expect(url).not.toContain('appsecret_proof=');
  });
});
