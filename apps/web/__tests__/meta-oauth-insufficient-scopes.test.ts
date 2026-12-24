/**
 * Polish-31.0.85 (Issue 7): OAuth callback validates granted scopes
 * against /me/permissions and refuses a connection that is missing
 * ads_management or business_management. The refused row is marked
 * revoked with revoke_reason='scopes_insufficient'.
 *
 * Shape test: we verify the callback source contains the required
 * logic. A full end-to-end runs through the OAuth state table + a
 * real fetch to Meta — that lives in the pre-release manual smoke
 * checklist. This test guards the regression where the required
 * logic silently disappears.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = readFileSync(resolve(__dirname, '../app/api/meta/callback/route.ts'), 'utf8');

describe('Polish-31.0.85: OAuth callback scope validation', () => {
  it('calls /me/permissions after the token exchange', () => {
    expect(SRC).toMatch(/\/me\/permissions/);
  });

  it('declares a required-scopes list containing ads_management and business_management', () => {
    expect(SRC).toMatch(/REQUIRED_SCOPES/);
    expect(SRC).toMatch(/ads_management/);
    expect(SRC).toMatch(/business_management/);
  });

  it('stores only scopes marked status=granted', () => {
    expect(SRC).toMatch(/p\.status\s*===\s*'granted'/);
  });

  it('marks the connection revoked with revoke_reason=scopes_insufficient when any required scope is missing', () => {
    expect(SRC).toMatch(/scopes_insufficient/);
    expect(SRC).toMatch(/revokedAt:\s*scopesInsufficient\s*\?\s*now\s*:\s*null/);
  });

  it('filters ad accounts to those with the ADVERTISE task', () => {
    expect(SRC).toMatch(/ADVERTISE/);
    expect(SRC).toMatch(
      /\.filter\(\(a\)\s*=>\s*\(a\.tasks\s*\?\?\s*\[\]\)\.includes\('ADVERTISE'\)\)/,
    );
  });

  it('redirects to the Meta tab with error=insufficient_permissions when scopes are missing', () => {
    expect(SRC).toMatch(/insufficient_permissions/);
    expect(SRC).toMatch(/missingScopes\.join\(','\)/);
  });
});
