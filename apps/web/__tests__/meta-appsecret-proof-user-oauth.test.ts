/**
 * Polish-31.0.88 (FIX 6): callMeta's appsecret_proof scoping includes
 * both 'fb_login_business' and 'fb_login_user_oauth'. Legacy BYOK /
 * manual-paste paths still skip the proof — their tokens may have
 * been issued by a different Meta app, so signing with OUR secret
 * would produce a bogus HMAC that Meta rejects.
 *
 * Shape test — the HMAC itself is covered by meta-appsecret-proof.test.ts.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = readFileSync(resolve(__dirname, '../../../packages/meta-api/src/client.ts'), 'utf8');

describe('Polish-31.0.88: appsecret_proof scoping for fb_login_user_oauth', () => {
  it('appends proof for both fb_login_business AND fb_login_user_oauth', () => {
    expect(SRC).toMatch(/shouldAppendProof\s*=[\s\S]{0,400}fb_login_business/);
    expect(SRC).toMatch(/shouldAppendProof\s*=[\s\S]{0,400}fb_login_user_oauth/);
  });

  it('BYOK / oauth / manual_* remain WITHOUT proof (not in the predicate)', () => {
    const idx = SRC.indexOf('shouldAppendProof');
    expect(idx).toBeGreaterThan(-1);
    const slice = SRC.slice(idx, idx + 400);
    expect(slice).not.toMatch(/'byok'/);
    expect(slice).not.toMatch(/'oauth'/);
    expect(slice).not.toMatch(/'manual_system_user_token'/);
    expect(slice).not.toMatch(/'manual_user_token'/);
  });
});
