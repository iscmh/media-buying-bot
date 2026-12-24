/**
 * Polish-31.0.89 (FIX 1): the USER-OAuth callback exchanges the
 * short-lived token for a long-lived one via grant_type=fb_exchange_token,
 * revalidates the long-lived token with /debug_token, and persists
 * tokenExpiresAt sourced from the revalidation response. A divergence
 * >5 min between the fb_exchange_token-derived expiry and the
 * revalidation expires_at is audited but does NOT fail the callback.
 *
 * Shape test — behavior is verified end-to-end in staged QA.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = readFileSync(resolve(__dirname, '../app/api/meta/callback/route.ts'), 'utf8');

describe('Polish-31.0.89: handleUserCallback long-lived token exchange + revalidation', () => {
  it('calls /oauth/access_token with grant_type=fb_exchange_token', () => {
    expect(SRC).toMatch(/grant_type.*fb_exchange_token/);
    expect(SRC).toMatch(/fb_exchange_token['"],\s*shortLivedToken/);
  });

  it('reads expires_in from the exchange response', () => {
    expect(SRC).toMatch(/expires_in\?:\s*number/);
    expect(SRC).toMatch(/longLivedExpiresInSec/);
  });

  it('revalidates with /debug_token and reads is_valid, app_id, type, scopes, user_id, expires_at', () => {
    expect(SRC).toMatch(/longLivedDebug\.is_valid\s*!==\s*true/);
    expect(SRC).toMatch(/longLivedDebug\.app_id\s*!==\s*appId/);
    expect(SRC).toMatch(/longLivedDebug\.type\s*!==\s*'USER'/);
    expect(SRC).toMatch(/REQUIRED_SCOPES\.filter/);
    expect(SRC).toMatch(/longLivedDebug\.user_id\s*!==\s*initialUserId/);
    expect(SRC).toMatch(/longLivedDebug\.expires_at/);
  });

  it('persists tokenExpiresAt sourced from the revalidation response (authoritative)', () => {
    expect(SRC).toMatch(/const tokenExpiresAt: Date = new Date\(longLivedExpiresAt\s*\*\s*1000\)/);
    // The commonCols block for USER rows passes tokenExpiresAt.
    expect(SRC).toMatch(/tokenExpiresAt,/);
  });

  it('logs a divergence warning when the two expiry sources differ >5 min (but does not fail)', () => {
    expect(SRC).toMatch(/meta_fb_login_user_expiry_divergence/);
    expect(SRC).toMatch(/Math\.abs\(longLivedExpiresAt\s*-\s*computedFromExchange\)\s*>\s*300/);
  });

  it('stores connectionMethod fb_login_user_oauth', () => {
    expect(SRC).toMatch(/connectionMethod:\s*'fb_login_user_oauth'\s*as\s*const/);
  });
});
