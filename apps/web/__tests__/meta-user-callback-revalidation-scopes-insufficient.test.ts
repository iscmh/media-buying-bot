/**
 * Polish-31.0.89 (FIX 1 gate #7): revalidation /debug_token returns a
 * scope set missing any of REQUIRED_SCOPES (e.g. ads_management) →
 * fail closed with revoke_reason 'revalidation_scopes_insufficient'.
 * Distinct from the pre-exchange 'scopes_insufficient' reason.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = readFileSync(resolve(__dirname, '../app/api/meta/callback/route.ts'), 'utf8');

describe('Polish-31.0.89: revalidation scopes insufficient fails closed', () => {
  it('computes longMissing against REQUIRED_SCOPES on the long-lived token', () => {
    expect(SRC).toMatch(
      /const longMissing = REQUIRED_SCOPES\.filter\(\(s\)\s*=>\s*!longScopes\.includes\(s\)\)/,
    );
    expect(SRC).toMatch(/longMissing\.length\s*>\s*0/);
  });

  it('uses revoke_reason + error code revalidation_scopes_insufficient (distinct from initial)', () => {
    expect(SRC).toMatch(
      /return failClosed\(\s*'revalidation_scopes_insufficient',\s*'revalidation_scopes_insufficient',\s*'meta_fb_login_user_long_lived_reverify_scopes_insufficient'/,
    );
    expect(SRC).toMatch(/revokeReason: 'scopes_insufficient'/); // initial
    expect(SRC).toMatch(/'revalidation_scopes_insufficient'/); // post-exchange
  });
});
