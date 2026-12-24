/**
 * Polish-31.0.88 (FIX 1): /api/meta/connect must choose the OAuth
 * mode from ?mode= override → META_LOGIN_MODE env → 'bisu' default,
 * allowlist-gate USER mode, and bind the chosen mode into the state
 * value (not into a trusted query string the callback reads later).
 *
 * Shape test — the behavior is verified end-to-end in staged QA.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { decodeOauthState, encodeOauthState } from '../app/api/meta/oauth-state';

const CONNECT_SRC = readFileSync(resolve(__dirname, '../app/api/meta/connect/route.ts'), 'utf8');
const CALLBACK_SRC = readFileSync(resolve(__dirname, '../app/api/meta/callback/route.ts'), 'utf8');

describe('Polish-31.0.88: /api/meta/connect mode routing', () => {
  it('reads ?mode= query param and env default via metaLoginMode()', () => {
    expect(CONNECT_SRC).toMatch(/searchParams\.get\(['"]mode['"]\)/);
    expect(CONNECT_SRC).toMatch(/metaLoginMode\(\)/);
  });

  it('allowlist-gates USER mode with isUserIdInMetaUserOauthAllowlist', () => {
    expect(CONNECT_SRC).toMatch(/isUserIdInMetaUserOauthAllowlist\(user\.id\)/);
    // The 403 copy for rejected users.
    expect(CONNECT_SRC).toMatch(/USER OAuth mode is restricted to test accounts/);
    expect(CONNECT_SRC).toMatch(/status:\s*403/);
  });

  it('writes an audit event on an allowlist rejection', () => {
    expect(CONNECT_SRC).toMatch(/meta_fb_login_user_oauth_denied_not_allowlisted/);
  });

  it('chooses the USER config_id for mode=user, BISU config_id for mode=bisu', () => {
    expect(CONNECT_SRC).toMatch(/metaUserOauthConfigId\(\)/);
    expect(CONNECT_SRC).toMatch(/metaFbLoginForBusinessConfigId\(\)/);
    expect(CONNECT_SRC).toMatch(/mode\s*===\s*'user'/);
  });

  it('only sends override_default_response_type on the BISU dialog URL', () => {
    expect(CONNECT_SRC).toMatch(
      /if\s*\(\s*mode\s*===\s*'bisu'\s*\)\s*\{[\s\S]*override_default_response_type/,
    );
  });

  it('binds mode into the state value (no ?mode= trust on callback)', () => {
    // Polish-31.0.90: encodeOauthState / decodeOauthState moved from
    // connect/route.ts into a dedicated oauth-state.ts module because
    // Next.js 14 route files reject non-HTTP exports at build time.
    // Both routes (and the callback) still bind/read mode through them.
    expect(CONNECT_SRC).toMatch(/encodeOauthState\(mode,\s*nonce\)/);
    expect(CONNECT_SRC).toMatch(/from '\.\.\/oauth-state'/);
    expect(CALLBACK_SRC).toMatch(/decodeOauthState\(stateFromMeta\)/);
    expect(CALLBACK_SRC).toMatch(/from '\.\.\/oauth-state'/);
  });

  it('encodeOauthState round-trips through decodeOauthState', () => {
    const nonce = 'a'.repeat(64);
    const bisu = encodeOauthState('bisu', nonce);
    expect(bisu).toBe(`bisu_${nonce}`);
    expect(decodeOauthState(bisu)).toEqual({ mode: 'bisu', nonce });
    const usr = encodeOauthState('user', nonce);
    expect(decodeOauthState(usr)).toEqual({ mode: 'user', nonce });
  });

  it('decodeOauthState rejects unknown mode prefixes and malformed nonces', () => {
    expect(decodeOauthState('attacker_deadbeef')).toBeNull();
    expect(decodeOauthState('bisu_')).toBeNull();
    expect(decodeOauthState('bisu_notHex')).toBeNull();
    expect(decodeOauthState('abc')).toBeNull();
  });

  it('callback branches on the decoded mode, not on req.nextUrl query', () => {
    // The dispatch must live inside the top-level GET AFTER the state
    // row is deleted, and must read the mode from the decoded state
    // (never from the query string).
    expect(CALLBACK_SRC).toMatch(/handleUserCallback\(/);
    expect(CALLBACK_SRC).toMatch(/handleBisuCallback\(/);
    expect(CALLBACK_SRC).toMatch(/if\s*\(mode\s*===\s*'user'\)/);
    // No usage of searchParams.get('mode') in the callback.
    expect(CALLBACK_SRC).not.toMatch(/searchParams\.get\(['"]mode['"]\)/);
  });

  it('records a meta_oauth_mode_mismatch audit when the state prefix is unknown', () => {
    expect(CALLBACK_SRC).toMatch(/meta_oauth_mode_mismatch/);
  });
});
