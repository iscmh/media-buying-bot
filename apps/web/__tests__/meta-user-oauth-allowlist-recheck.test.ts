/**
 * Polish-31.0.89 (FIX 3): META_USER_OAUTH_ALLOWLIST is rechecked at
 * the TOP of handleUserCallback. If an operator removes the signed-in
 * user from the allowlist between the /connect redirect and the
 * /callback return, we never exchange the code and never upsert a
 * connection row for that user.
 *
 * Shape test — the allowlist helper itself (env-read, parse, membership)
 * has its own unit coverage in meta-user-mode-allowlist.test.ts.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isUserIdInMetaUserOauthAllowlist } from '@mbb/shared';

const CALLBACK = readFileSync(resolve(__dirname, '../app/api/meta/callback/route.ts'), 'utf8');

describe('Polish-31.0.89: callback re-reads META_USER_OAUTH_ALLOWLIST', () => {
  it('imports isUserIdInMetaUserOauthAllowlist', () => {
    expect(CALLBACK).toMatch(/isUserIdInMetaUserOauthAllowlist/);
    expect(CALLBACK).toMatch(/from '@mbb\/shared'/);
  });

  it('runs the check FIRST in handleUserCallback — before any code exchange', () => {
    const callbackIdx = CALLBACK.indexOf('async function handleUserCallback');
    const checkIdx = CALLBACK.indexOf('isUserIdInMetaUserOauthAllowlist', callbackIdx);
    const exchangeIdx = CALLBACK.indexOf('/oauth/access_token', callbackIdx);
    // The allowlist check appears after the function's open brace…
    expect(checkIdx).toBeGreaterThan(callbackIdx);
    // …and before the first code-exchange URL construction.
    expect(checkIdx).toBeLessThan(exchangeIdx);
  });

  it('audits meta_user_oauth_allowlist_revoked_during_callback and redirects unauthorized_mode', () => {
    expect(CALLBACK).toMatch(/meta_user_oauth_allowlist_revoked_during_callback/);
    expect(CALLBACK).toMatch(/'unauthorized_mode'/);
  });
});

describe('Polish-31.0.89: allowlist helper is a direct env read (not cached)', () => {
  const ENV_KEY = 'META_USER_OAUTH_ALLOWLIST';
  const prev = process.env[ENV_KEY];

  beforeEach(() => {
    delete process.env[ENV_KEY];
  });
  afterEach(() => {
    if (prev === undefined) delete process.env[ENV_KEY];
    else process.env[ENV_KEY] = prev;
  });

  it('a flipped env between calls is observed (no module-level cache)', () => {
    const uid = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
    process.env[ENV_KEY] = uid;
    expect(isUserIdInMetaUserOauthAllowlist(uid)).toBe(true);
    process.env[ENV_KEY] = '';
    expect(isUserIdInMetaUserOauthAllowlist(uid)).toBe(false);
  });
});
