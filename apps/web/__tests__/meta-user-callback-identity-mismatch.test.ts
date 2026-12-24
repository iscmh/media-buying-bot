/**
 * Polish-31.0.89 (FIX 1 gate #8): the short-lived /debug_token's
 * user_id (initialUserId) MUST equal the long-lived revalidation's
 * user_id. Any divergence — including a missing id on either side —
 * fails closed with revoke_reason 'identity_mismatch'.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = readFileSync(resolve(__dirname, '../app/api/meta/callback/route.ts'), 'utf8');

describe('Polish-31.0.89: identity mismatch fails closed', () => {
  it('captures the initial (short-lived) user_id', () => {
    expect(SRC).toMatch(/const initialUserId = debugData\.user_id\s*\?\?\s*null/);
  });

  it('compares long-lived user_id vs initial and fails closed on any gap', () => {
    expect(SRC).toMatch(
      /!initialUserId\s*\|\|\s*!longLivedDebug\.user_id\s*\|\|\s*longLivedDebug\.user_id\s*!==\s*initialUserId/,
    );
  });

  it("uses revoke_reason + error code 'identity_mismatch'", () => {
    expect(SRC).toMatch(
      /return failClosed\(\s*'identity_mismatch',\s*'identity_mismatch',\s*'meta_fb_login_user_long_lived_reverify_identity_mismatch'/,
    );
  });
});
