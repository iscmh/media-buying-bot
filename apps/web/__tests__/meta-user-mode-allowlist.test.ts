/**
 * Polish-31.0.88 (FIX 11): the USER-OAuth allowlist is a CSV of
 * auth.users.id UUIDs. Empty / unset = feature off. Case-insensitive
 * match on each UUID; whitespace tolerant around each entry.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isUserIdInMetaUserOauthAllowlist, metaUserOauthAllowlist } from '@mbb/shared';

const A = '11111111-1111-1111-1111-111111111111';
const B = '22222222-2222-2222-2222-222222222222';
const C = '33333333-3333-3333-3333-333333333333';

describe('Polish-31.0.88: META_USER_OAUTH_ALLOWLIST CSV parser', () => {
  const originalEnv = process.env['META_USER_OAUTH_ALLOWLIST'];

  beforeEach(() => {
    delete process.env['META_USER_OAUTH_ALLOWLIST'];
  });

  afterEach(() => {
    if (originalEnv === undefined) delete process.env['META_USER_OAUTH_ALLOWLIST'];
    else process.env['META_USER_OAUTH_ALLOWLIST'] = originalEnv;
  });

  it('empty env returns [] (feature off)', () => {
    expect(metaUserOauthAllowlist()).toEqual([]);
    expect(isUserIdInMetaUserOauthAllowlist(A)).toBe(false);
  });

  it('unset env is treated as empty', () => {
    delete process.env['META_USER_OAUTH_ALLOWLIST'];
    expect(isUserIdInMetaUserOauthAllowlist(A)).toBe(false);
  });

  it('parses a single UUID', () => {
    process.env['META_USER_OAUTH_ALLOWLIST'] = A;
    expect(metaUserOauthAllowlist()).toEqual([A]);
    expect(isUserIdInMetaUserOauthAllowlist(A)).toBe(true);
    expect(isUserIdInMetaUserOauthAllowlist(B)).toBe(false);
  });

  it('parses a CSV, trims whitespace, drops empties', () => {
    process.env['META_USER_OAUTH_ALLOWLIST'] = ` ${A} , ${B} ,, `;
    expect(metaUserOauthAllowlist()).toEqual([A, B]);
    expect(isUserIdInMetaUserOauthAllowlist(B)).toBe(true);
    expect(isUserIdInMetaUserOauthAllowlist(C)).toBe(false);
  });

  it('is case-insensitive', () => {
    process.env['META_USER_OAUTH_ALLOWLIST'] = A.toUpperCase();
    expect(isUserIdInMetaUserOauthAllowlist(A)).toBe(true);
    expect(isUserIdInMetaUserOauthAllowlist(A.toUpperCase())).toBe(true);
  });

  it('rejects null / undefined / empty userId', () => {
    process.env['META_USER_OAUTH_ALLOWLIST'] = A;
    expect(isUserIdInMetaUserOauthAllowlist(null)).toBe(false);
    expect(isUserIdInMetaUserOauthAllowlist(undefined)).toBe(false);
    expect(isUserIdInMetaUserOauthAllowlist('')).toBe(false);
  });
});
