/**
 * Polish-31.0.89 (FIX 1 gate #5): revalidation /debug_token returns a
 * different app_id → fail closed with revoke_reason
 * 'revalidation_wrong_app_id', distinct from the initial
 * 'wrong_app_id' reason used before the long-lived exchange.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = readFileSync(resolve(__dirname, '../app/api/meta/callback/route.ts'), 'utf8');

describe('Polish-31.0.89: revalidation app_id mismatch fails closed', () => {
  it('gates longLivedDebug.app_id !== appId', () => {
    expect(SRC).toMatch(/longLivedDebug\.app_id\s*!==\s*appId/);
  });

  it('uses revoke_reason + error code revalidation_wrong_app_id (distinct from initial wrong_app_id)', () => {
    expect(SRC).toMatch(
      /return failClosed\(\s*'revalidation_wrong_app_id',\s*'revalidation_wrong_app_id',\s*'meta_fb_login_user_long_lived_reverify_wrong_app_id'/,
    );
    // Confirm both reasons live in the file (pre- and post-exchange).
    expect(SRC).toMatch(/revokeReason: 'wrong_app_id'/);
    expect(SRC).toMatch(/'revalidation_wrong_app_id'/);
  });
});
