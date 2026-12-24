/**
 * Polish-31.0.88 (FIX 3): if the fb_exchange_token call fails, the
 * USER-OAuth callback must still carry on using the short-lived token
 * — persist tokenExpiresAt from the short-lived debug_token's
 * expires_at (not null), audit `meta_fb_login_user_long_lived_exchange_failed`,
 * and NOT fail the connect.
 *
 * Shape test — the behavior is verified end-to-end in staged QA.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = readFileSync(resolve(__dirname, '../app/api/meta/callback/route.ts'), 'utf8');

describe('Polish-31.0.88: short-lived fallback when long-lived exchange fails', () => {
  it('audits meta_fb_login_user_long_lived_exchange_failed on non-OK', () => {
    expect(SRC).toMatch(/meta_fb_login_user_long_lived_exchange_failed/);
  });

  it('keeps shortLivedToken as the accessToken when exchange fails', () => {
    // Pre-exchange: `let accessToken = shortLivedToken;`
    expect(SRC).toMatch(/let\s+accessToken\s*=\s*shortLivedToken/);
    // Exchange only reassigns accessToken inside the success branch.
    expect(SRC).toMatch(/accessToken\s*=\s*exBody\.access_token/);
  });

  it('writes tokenExpiresAt from the short-lived expires_at when exchange failed', () => {
    // Else-branch: longLivedExchangeOk=false → use shortLivedExpiresAt
    expect(SRC).toMatch(/shortLivedExpiresAt\s*>\s*0/);
    expect(SRC).toMatch(/new Date\(shortLivedExpiresAt\s*\*\s*1000\)/);
  });

  it('does NOT error-redirect on a failed long-lived exchange', () => {
    // The only `errorRedirect` on the user-flow path should be for
    // code_exchange_failed / token_validation_failed / wrong_app_id /
    // token_invalid / me_failed — NOT for long_lived_exchange_failed.
    const idx = SRC.indexOf('long_lived_exchange_failed');
    expect(idx).toBeGreaterThan(-1);
    // Grab the next 400 chars — must NOT contain `return errorRedirect`.
    const after = SRC.slice(idx, idx + 400);
    expect(after).not.toMatch(/return\s+errorRedirect/);
  });
});
