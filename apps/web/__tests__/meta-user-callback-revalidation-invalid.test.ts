/**
 * Polish-31.0.89 (FIX 1 gate #4): revalidation /debug_token returns
 * is_valid=false → fail closed with revoke_reason 'revalidation_invalid'
 * and redirect ?error=revalidation_invalid.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = readFileSync(resolve(__dirname, '../app/api/meta/callback/route.ts'), 'utf8');

describe('Polish-31.0.89: revalidation is_valid=false fails closed', () => {
  it('gates is_valid !== true after the long-lived debug_token read', () => {
    expect(SRC).toMatch(/longLivedDebug\.is_valid\s*!==\s*true/);
  });

  it('uses revoke_reason + error code revalidation_invalid', () => {
    expect(SRC).toMatch(
      /return failClosed\(\s*'revalidation_invalid',\s*'revalidation_invalid',\s*'meta_fb_login_user_long_lived_reverify_invalid'/,
    );
  });
});
