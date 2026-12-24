/**
 * Polish-31.0.87 (FIX 1): when debug_token returns with missing
 * required scopes, the callback MUST short-circuit — no call to
 * /me/adaccounts, no call to /act_{id}. The row is marked revoked
 * with `scopes_insufficient` (only if an existing BISU row for this
 * identity exists) and the user is redirected to the Settings page
 * with ?error=insufficient_permissions&missing=...
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = readFileSync(resolve(__dirname, '../app/api/meta/callback/route.ts'), 'utf8');

describe('Polish-31.0.87: scopes_insufficient short-circuits before asset discovery', () => {
  it('computes missingScopes from REQUIRED_SCOPES - grantedScopes', () => {
    expect(SRC).toMatch(/REQUIRED_SCOPES\.filter\(\(s\)\s*=>\s*!grantedScopes\.includes\(s\)\)/);
  });

  it('short-circuits with scopes_insufficient BEFORE the asset-discovery branch', () => {
    const insufficientIdx = SRC.indexOf('if (scopesInsufficient)');
    expect(insufficientIdx).toBeGreaterThan(-1);
    // The short-circuit RETURN must precede any call to the asset
    // discovery helpers: fetchAdAccountDirect / fetchMeAdAccountsFallback.
    const actDirectCallIdx = SRC.indexOf('await Promise.all(');
    const fallbackCallIdx = SRC.indexOf('fetchMeAdAccountsFallback({');
    const returnIdx = SRC.indexOf("error: 'insufficient_permissions'");
    expect(returnIdx).toBeGreaterThan(-1);
    expect(actDirectCallIdx).toBeGreaterThan(-1);
    expect(fallbackCallIdx).toBeGreaterThan(-1);
    expect(returnIdx).toBeLessThan(actDirectCallIdx);
    expect(returnIdx).toBeLessThan(fallbackCallIdx);
  });

  it('redirects with ?error=insufficient_permissions&missing=...', () => {
    expect(SRC).toMatch(/'insufficient_permissions'/);
    expect(SRC).toMatch(/missing:\s*missingScopes\.join/);
  });

  it('logs the scopes_insufficient audit event with safe diagnostic fields', () => {
    expect(SRC).toMatch(/meta_fb_login_business_scopes_insufficient/);
    expect(SRC).toMatch(/granted_scopes:\s*grantedScopes/);
    expect(SRC).toMatch(/missing_scopes:\s*missingScopes/);
    expect(SRC).toMatch(/token_type:/);
    expect(SRC).toMatch(/app_id_match:/);
    expect(SRC).toMatch(/is_valid:/);
  });

  it('only revokes an existing BISU row — never a brand-new attempt', () => {
    // The scopes_insufficient branch calls findExistingBisuConnection
    // and only revokes when existing is truthy. A brand-new attempt
    // has no prior row and should fall through to the redirect.
    expect(SRC).toMatch(/findExistingBisuConnection\(user\.id,\s*debugData\.user_id\)/);
    expect(SRC).toMatch(/revokeReason:\s*'scopes_insufficient'/);
  });

  it('the diagnostic debug_token_result audit event fires BEFORE any downstream Graph call', () => {
    // debug_token_result event must come before the /me call and the
    // granular_scopes-driven /act_{id} loop.
    const diagIdx = SRC.indexOf('meta_fb_login_business_debug_token_result');
    const meUrlIdx = SRC.indexOf('metaGraphBase()}/me`');
    const actDirectIdx = SRC.indexOf('fetchAdAccountDirect');
    expect(diagIdx).toBeGreaterThan(-1);
    expect(meUrlIdx).toBeGreaterThan(diagIdx);
    expect(actDirectIdx).toBeGreaterThan(diagIdx);
  });
});
