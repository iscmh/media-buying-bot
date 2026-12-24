import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { appsecretProof } from '@/lib/meta/signed-request';

/**
 * Polish-31.0.83: appsecret_proof is HMAC-SHA256(access_token,
 * app_secret), hex-encoded. Meta's doc example:
 *
 *   https://developers.facebook.com/docs/graph-api/security
 *
 * The exact token/secret from Meta's docs page isn't a stable public
 * vector, so we verify our implementation against Node's built-in
 * crypto with a few shaped inputs — same algorithm Meta uses.
 */

describe('appsecret_proof', () => {
  it('matches a hand-computed hex HMAC-SHA256 for a shaped access_token', () => {
    const accessToken = 'EAABsbCS1iHgBAEsXZBxgZC3qV9ZCsZCZCd1b2c3d4eXAMPLEb9f0g1h2i3j4k5l6m7n8o9p0';
    const appSecret = '0123456789abcdef0123456789abcdef';
    const expected = createHmac('sha256', appSecret).update(accessToken).digest('hex');
    expect(appsecretProof(accessToken, appSecret)).toBe(expected);
    expect(expected).toMatch(/^[0-9a-f]{64}$/);
  });

  it('produces 64-char lowercase hex output', () => {
    const out = appsecretProof('any_token_shape', 'any_secret');
    expect(out).toMatch(/^[0-9a-f]{64}$/);
  });

  it('is sensitive to both token and secret', () => {
    const a = appsecretProof('tokenA', 'secret');
    const b = appsecretProof('tokenB', 'secret');
    const c = appsecretProof('tokenA', 'secret2');
    expect(a).not.toBe(b);
    expect(a).not.toBe(c);
    expect(b).not.toBe(c);
  });
});
