/**
 * Polish-31.0.89 (FIX 1 gate #1): long-lived exchange returns 500 OR
 * missing access_token → fail closed. The USER callback must:
 *   - audit 'meta_fb_login_user_long_lived_exchange_failed'
 *   - NOT upsert a successful connection (no insert/update after this
 *     point with a non-revoked row)
 *   - redirect with ?error=long_lived_exchange_failed
 *   - revoke any existing user-oauth row with revokeReason
 *     'long_lived_exchange_failed'
 *
 * Shape test — the behavior is verified end-to-end in staged QA.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = readFileSync(resolve(__dirname, '../app/api/meta/callback/route.ts'), 'utf8');

describe('Polish-31.0.89: handleUserCallback — long-lived exchange failure fails closed', () => {
  it('fails closed on non-OK exchange response', () => {
    // The gate is `if (!exRes.ok || !exBody.access_token)` and the
    // fail path uses failClosed(revokeReason='long_lived_exchange_failed').
    expect(SRC).toMatch(/!exRes\.ok\s*\|\|\s*!exBody\.access_token/);
    expect(SRC).toMatch(/'long_lived_exchange_failed'/);
  });

  it('audits meta_fb_login_user_long_lived_exchange_failed', () => {
    expect(SRC).toMatch(/meta_fb_login_user_long_lived_exchange_failed/);
  });

  it('calls failClosed() (so it revokes + redirects) for exchange failure', () => {
    // There must be a `return failClosed(` with revokeReason first arg
    // = 'long_lived_exchange_failed'.
    expect(SRC).toMatch(
      /return failClosed\(\s*'long_lived_exchange_failed',\s*'long_lived_exchange_failed'/,
    );
  });

  it('removed the previous short-lived fallback entirely', () => {
    // The 31.0.88 fallback kept `accessToken = shortLivedToken` and
    // continued persisting it. 31.0.89 fails closed instead — the
    // reassignment pattern is gone.
    expect(SRC).not.toMatch(/let\s+accessToken\s*=\s*shortLivedToken/);
    expect(SRC).not.toMatch(/longLivedExchangeOk/);
  });
});
