/**
 * Polish-31.0.89 (FIX 1 gate #6): revalidation /debug_token returns a
 * token type other than USER (PAGE, SYSTEM_USER, APP, …) → fail closed
 * with revoke_reason 'revalidation_wrong_token_type'.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = readFileSync(resolve(__dirname, '../app/api/meta/callback/route.ts'), 'utf8');

describe('Polish-31.0.89: revalidation wrong token type fails closed', () => {
  it("gates longLivedDebug.type !== 'USER'", () => {
    expect(SRC).toMatch(/longLivedDebug\.type\s*!==\s*'USER'/);
  });

  it('uses revoke_reason + error code revalidation_wrong_token_type', () => {
    expect(SRC).toMatch(
      /return failClosed\(\s*'revalidation_wrong_token_type',\s*'revalidation_wrong_token_type',\s*'meta_fb_login_user_long_lived_reverify_wrong_type'/,
    );
  });
});
