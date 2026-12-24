/**
 * Polish-31.0.89 (FIX 1 gates #2 and #9): token expiry envelope checks.
 *
 *   - fb_exchange_token response expires_in missing / <=0 / > 70 days
 *     → revoke 'token_expiry_invalid' / error code 'token_expiry_invalid'
 *   - revalidation /debug_token expires_at missing / negative /
 *     in the past / > now+70 days → revoke 'revalidation_expiry_invalid' /
 *     error code 'revalidation_expiry_invalid'
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = readFileSync(resolve(__dirname, '../app/api/meta/callback/route.ts'), 'utf8');

describe('Polish-31.0.89: expiry envelope fails closed', () => {
  it('defines SEVENTY_DAYS_SEC = 6,048,000', () => {
    expect(SRC).toMatch(/SEVENTY_DAYS_SEC\s*=\s*70\s*\*\s*24\s*\*\s*60\s*\*\s*60/);
  });

  it('gates fb_exchange_token expires_in by (0, SEVENTY_DAYS_SEC]', () => {
    expect(SRC).toMatch(
      /!Number\.isFinite\(rawExpiresIn\)\s*\|\|\s*rawExpiresIn\s*<=\s*0\s*\|\|\s*rawExpiresIn\s*>\s*SEVENTY_DAYS_SEC/,
    );
    expect(SRC).toMatch(
      /return failClosed\(\s*'token_expiry_invalid',\s*'token_expiry_invalid',\s*'meta_fb_login_user_token_expiry_invalid'/,
    );
  });

  it('gates revalidation expires_at by (nowSec, nowSec+SEVENTY_DAYS_SEC]', () => {
    expect(SRC).toMatch(
      /longLivedExpiresAt\s*<=\s*0\s*\|\|\s*longLivedExpiresAt\s*<=\s*nowSec\s*\|\|\s*longLivedExpiresAt\s*>\s*nowSec\s*\+\s*SEVENTY_DAYS_SEC/,
    );
    expect(SRC).toMatch(
      /return failClosed\(\s*'revalidation_expiry_invalid',\s*'revalidation_expiry_invalid',\s*'meta_fb_login_user_long_lived_reverify_expiry_invalid'/,
    );
  });
});
