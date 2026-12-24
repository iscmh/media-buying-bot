/**
 * Polish-31.0.88 (FIX 3): the USER-OAuth callback must exchange the
 * short-lived token for a long-lived one via
 * grant_type=fb_exchange_token, re-verify the long-lived token with
 * /debug_token, and persist `token_expires_at` as the ACTUAL expiry
 * (now() + expires_in, or the long-lived debug_token's expires_at),
 * never as null (which the BISU path uses for non-expiring tokens).
 *
 * Shape test — the behavior is verified end-to-end in staged QA.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = readFileSync(resolve(__dirname, '../app/api/meta/callback/route.ts'), 'utf8');

describe('Polish-31.0.88: handleUserCallback long-lived token exchange', () => {
  it('calls /oauth/access_token with grant_type=fb_exchange_token', () => {
    expect(SRC).toMatch(/grant_type.*fb_exchange_token/);
    expect(SRC).toMatch(/fb_exchange_token['"],\s*shortLivedToken/);
  });

  it('reads expires_in from the exchange response', () => {
    expect(SRC).toMatch(/expires_in\?:\s*number/);
    expect(SRC).toMatch(/longLivedExpiresInSec/);
  });

  it('re-verifies the long-lived token with /debug_token', () => {
    const reverify = SRC.indexOf('long_lived_reverify_mismatch');
    expect(reverify).toBeGreaterThan(-1);
    // The reverify block checks is_valid AND scopes AND app_id.
    const slice = SRC.slice(reverify - 2000, reverify + 500);
    expect(slice).toMatch(/is_valid\s*===\s*true/);
    expect(slice).toMatch(/REQUIRED_SCOPES/);
    expect(slice).toMatch(/app_id\s*!==\s*appId/);
  });

  it('persists tokenExpiresAt (never null) when a long-lived token was issued', () => {
    // The commonCols block for USER rows passes tokenExpiresAt.
    expect(SRC).toMatch(/tokenExpiresAt,/);
    // And constructs the Date from the long-lived epoch.
    expect(SRC).toMatch(/new Date\(chosenEpoch\s*\*\s*1000\)/);
  });

  it('prefers debug_token expires_at over the computed value', () => {
    // chosenEpoch = longLivedExpiresAt || computedFromExchange
    expect(SRC).toMatch(/longLivedExpiresAt\s*\|\|\s*computedFromExchange/);
  });

  it('logs a divergence warning when the two expiry sources differ >5 min', () => {
    expect(SRC).toMatch(/meta_fb_login_user_expiry_divergence/);
    expect(SRC).toMatch(/Math\.abs\(longLivedExpiresAt\s*-\s*computedFromExchange\)\s*>\s*300/);
  });

  it('stores connectionMethod fb_login_user_oauth', () => {
    expect(SRC).toMatch(/connectionMethod:\s*'fb_login_user_oauth'\s*as\s*const/);
  });
});
