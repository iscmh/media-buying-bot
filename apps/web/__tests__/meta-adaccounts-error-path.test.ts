/**
 * Polish-31.0.86: /me/adaccounts response handling in the OAuth
 * callback distinguishes between HTTP errors, Graph API `error` field,
 * empty data arrays (no ad accounts granted) and valid payloads.
 *
 * Also validates that returned ad accounts are cross-checked against
 * the granular_scopes[ads_management].target_ids from /debug_token.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = readFileSync(resolve(__dirname, '../app/api/meta/callback/route.ts'), 'utf8');

describe('Polish-31.0.86: /me/adaccounts error paths', () => {
  it('flags HTTP non-2xx as adaccounts_fetch_failed', () => {
    expect(SRC).toMatch(/!aaRes\.ok/);
    expect(SRC).toMatch(/'adaccounts_fetch_failed'/);
  });

  it('treats a response body with an `error` field as failed', () => {
    expect(SRC).toMatch(/aaBody\.error/);
  });

  it('runs the failed-body through sanitizeMetaResponse before logging', () => {
    expect(SRC).toMatch(/meta_fb_login_business_adaccounts_fetch_failed/);
    expect(SRC).toMatch(/sanitizeMetaResponse/);
  });

  it('never logs the raw body of a /me/adaccounts response', () => {
    expect(SRC).not.toMatch(/eventData:[^{]*\{[^}]*raw_body/);
  });

  it('distinguishes an empty-data array from a fetch failure', () => {
    expect(SRC).toMatch(/'no_ad_accounts_granted'/);
    expect(SRC).toMatch(/noAdAccountsGranted/);
  });

  it('cross-checks returned ad accounts against granular_scopes.target_ids', () => {
    expect(SRC).toMatch(/adsManagementTargets/);
    expect(SRC).toMatch(/g\.scope\s*===\s*'ads_management'/);
  });

  it('warns (not blocks) when an ad account is missing from granular_scopes', () => {
    expect(SRC).toMatch(/meta_fb_login_business_adaccount_not_in_granular/);
  });

  it('only persists ad accounts that are in granular_scopes[ads_management].target_ids', () => {
    expect(SRC).toMatch(/adsManagementTargets\.has\(a\.id\)/);
  });

  it('marks the connection revoked with no_ad_accounts_granted on empty intersection', () => {
    expect(SRC).toMatch(/no_ad_accounts_granted/);
    expect(SRC).toMatch(/shouldRevoke/);
  });

  it('redirects to the settings page with error=no_ad_accounts on empty-grant path', () => {
    expect(SRC).toMatch(/'no_ad_accounts'/);
  });
});
