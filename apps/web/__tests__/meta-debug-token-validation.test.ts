/**
 * Polish-31.0.86: OAuth callback introspects the BISU token via
 * /v27.0/debug_token (NOT /me/permissions) and validates app_id,
 * is_valid, scopes and granular_scopes before persisting a non-
 * revoked row.
 *
 * Shape test: we verify the callback source contains the required
 * logic. A full end-to-end runs through the OAuth state table + a
 * real fetch to Meta — that lives in the pre-release manual smoke
 * checklist.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = readFileSync(resolve(__dirname, '../app/api/meta/callback/route.ts'), 'utf8');

describe('Polish-31.0.86: debug_token-driven scope validation', () => {
  it('calls /debug_token for introspection', () => {
    expect(SRC).toMatch(/\/debug_token/);
  });

  it('does NOT build a URL against /me/permissions on BISU tokens (wrong endpoint)', () => {
    // Allow the string in the explanatory comment block above the
    // route handler, but assert no live URL is constructed against it.
    expect(SRC).not.toMatch(/new\s+URL\([^)]*\/me\/permissions/);
    expect(SRC).not.toMatch(/`\$\{metaGraphBase\(\)\}\/me\/permissions/);
  });

  it('builds the app access token as {META_APP_ID}|{META_APP_SECRET}', () => {
    expect(SRC).toMatch(/`\$\{appId\}\|\$\{appSecret\}`/);
  });

  it('sends the BISU token as input_token and the app token as access_token', () => {
    expect(SRC).toMatch(/input_token['"],\s*accessToken\)?/);
    expect(SRC).toMatch(/access_token['"],\s*`\$\{appId\}\|\$\{appSecret\}`/);
  });

  it('rejects responses where is_valid is not true with revoke_reason=token_invalid', () => {
    expect(SRC).toMatch(/is_valid\s*!==\s*true/);
    expect(SRC).toMatch(/'token_invalid'/);
  });

  it('rejects responses whose app_id does not match META_APP_ID (wrong_app_id)', () => {
    expect(SRC).toMatch(/debugData\.app_id\s*!==\s*appId/);
    expect(SRC).toMatch(/'wrong_app_id'/);
    expect(SRC).toMatch(/meta_fb_login_business_wrong_app_id/);
  });

  it('warns but does not block when token type is not SYSTEM_USER', () => {
    expect(SRC).toMatch(/SYSTEM_USER/);
    expect(SRC).toMatch(/meta_fb_login_business_not_system_user/);
  });

  it('enforces REQUIRED_SCOPES containing ads_management and business_management', () => {
    expect(SRC).toMatch(/REQUIRED_SCOPES/);
    expect(SRC).toMatch(/'ads_management'/);
    expect(SRC).toMatch(/'business_management'/);
  });

  it('marks the row revoked with revoke_reason=scopes_insufficient when any required scope is missing', () => {
    expect(SRC).toMatch(/'scopes_insufficient'/);
  });

  it('persists the full snapshot shape into scopes_json', () => {
    expect(SRC).toMatch(/scopes:\s*grantedScopes/);
    expect(SRC).toMatch(/granular_scopes:\s*granularScopes/);
    expect(SRC).toMatch(/token_type:/);
    expect(SRC).toMatch(/app_id:/);
    expect(SRC).toMatch(/debug_token_at:/);
  });

  it('logs a non-blocking audit event when expires_at is non-zero (BISU should be 0)', () => {
    expect(SRC).toMatch(/meta_fb_login_business_expiring_token/);
  });

  it('calls sanitizeMetaResponse before logging a failed debug_token body', () => {
    expect(SRC).toMatch(/sanitizeMetaResponse/);
  });

  it('never returns the token in error body logs', () => {
    // Ensure no code path stringifies the raw access token or app
    // access token into an event payload.
    expect(SRC).not.toMatch(/eventData[^{]*\{[^}]*accessToken/);
    expect(SRC).not.toMatch(/eventData[^{]*\{[^}]*input_token/);
  });
});
