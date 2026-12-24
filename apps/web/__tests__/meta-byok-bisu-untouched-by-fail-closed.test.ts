/**
 * Polish-31.0.89 (FIX 4): the new fail-closed revocations in
 * handleUserCallback ONLY touch rows that belong to the user AND were
 * created by the USER OAuth flow (connectionMethod='fb_login_user_oauth').
 * BYOK, BISU and manual sibling rows must remain untouched.
 *
 * Covered here (structural grep):
 *   - every revoke call inside handleUserCallback goes through
 *     markConnectionRevoked({ connectionId: existing.id, ... })
 *     where `existing` comes from findExistingUserOauthConnection,
 *     which is itself scoped to connection_method='fb_login_user_oauth'
 *     and deletedAt IS NULL;
 *   - BISU uses findExistingBisuConnection, distinct from the USER
 *     helper; the two helpers do not share rows.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const CALLBACK = readFileSync(resolve(__dirname, '../app/api/meta/callback/route.ts'), 'utf8');
const ACTION = readFileSync(
  resolve(__dirname, '../app/settings/connections/meta/select-accounts/actions.ts'),
  'utf8',
);

describe('Polish-31.0.89: USER fail-closed does not touch BYOK or BISU rows', () => {
  it('findExistingUserOauthConnection is scoped to fb_login_user_oauth AND deletedAt IS NULL', () => {
    // The helper's WHERE clause should include both filters.
    const idx = CALLBACK.indexOf('async function findExistingUserOauthConnection');
    expect(idx).toBeGreaterThan(-1);
    const body = CALLBACK.slice(idx, idx + 800);
    expect(body).toMatch(/connectionMethod.*fb_login_user_oauth/);
    expect(body).toMatch(/isNull\(schema\.metaConnections\.deletedAt\)/);
  });

  it('findExistingBisuConnection is a DIFFERENT helper scoped to fb_login_business', () => {
    const idx = CALLBACK.indexOf('async function findExistingBisuConnection');
    expect(idx).toBeGreaterThan(-1);
    const body = CALLBACK.slice(idx, idx + 800);
    expect(body).toMatch(/connectionMethod.*fb_login_business/);
    expect(body).toMatch(/isNull\(schema\.metaConnections\.deletedAt\)/);
  });

  it('every new fail-closed revoke routes through markConnectionRevoked on the USER row', () => {
    // The failClosed helper only revokes the row returned by
    // findExistingUserOauthConnection — it never touches BYOK/BISU/manual.
    const idx = CALLBACK.indexOf('const failClosed = async');
    expect(idx).toBeGreaterThan(-1);
    const body = CALLBACK.slice(idx, idx + 1200);
    expect(body).toMatch(/findExistingUserOauthConnection\(user\.id,\s*initialUserId\)/);
    expect(body).toMatch(/markConnectionRevoked\(\{\s*connectionId:\s*existing\.id/);
    // It must NOT reach for BISU / BYOK / other methods.
    expect(body).not.toMatch(/fb_login_business/);
    expect(body).not.toMatch(/byok/i);
  });

  it('markConnectionRevoked updates only the row with the given id (no mass update)', () => {
    const idx = CALLBACK.indexOf('async function markConnectionRevoked');
    expect(idx).toBeGreaterThan(-1);
    const body = CALLBACK.slice(idx, idx + 800);
    expect(body).toMatch(/\.where\(eq\(schema\.metaConnections\.id,\s*args\.connectionId\)\)/);
  });

  it('selection-action allowlist check is scoped to fb_login_user_oauth only', () => {
    expect(ACTION).toMatch(
      /conn\.connectionMethod\s*===\s*'fb_login_user_oauth'\s*&&\s*!isUserIdInMetaUserOauthAllowlist\(user\.id\)/,
    );
  });
});
