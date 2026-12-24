import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  MetaSignedRequestError,
  appsecretProof,
  parseMetaSignedRequest,
} from '@/lib/meta/signed-request';

/**
 * Polish-31.0.83: tests the Meta signed_request parser used by
 * /api/meta/deauthorize and /api/meta/data-deletion.
 *
 * Reference: https://developers.facebook.com/docs/facebook-login/guides/advanced/manual-flow/#parsingsr
 */

const APP_SECRET = 'test_app_secret_do_not_use_in_prod';

function base64Url(buf: Buffer): string {
  return buf.toString('base64').replace(/=+$/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function makeSignedRequest(payload: Record<string, unknown>, secret: string): string {
  const payloadStr = JSON.stringify({ algorithm: 'HMAC-SHA256', ...payload });
  const payloadB64 = base64Url(Buffer.from(payloadStr, 'utf8'));
  const sig = createHmac('sha256', secret).update(payloadB64).digest();
  return `${base64Url(sig)}.${payloadB64}`;
}

describe('parseMetaSignedRequest', () => {
  it('returns the payload when the signature verifies', () => {
    const signed = makeSignedRequest(
      { user_id: '10215432875462345', issued_at: 1700000000 },
      APP_SECRET,
    );
    const payload = parseMetaSignedRequest(signed, APP_SECRET);
    expect(payload.user_id).toBe('10215432875462345');
    expect(payload.algorithm).toBe('HMAC-SHA256');
  });

  it('rejects a tampered signature', () => {
    const signed = makeSignedRequest({ user_id: 'u1' }, APP_SECRET);
    const [, payloadB64] = signed.split('.');
    const bad = `AAAA.${payloadB64}`;
    expect(() => parseMetaSignedRequest(bad, APP_SECRET)).toThrowError(MetaSignedRequestError);
  });

  it('rejects a wrong secret', () => {
    const signed = makeSignedRequest({ user_id: 'u1' }, APP_SECRET);
    expect(() => parseMetaSignedRequest(signed, 'other_secret')).toThrowError(
      MetaSignedRequestError,
    );
  });

  it('rejects missing user_id', () => {
    const signed = makeSignedRequest({}, APP_SECRET);
    expect(() => parseMetaSignedRequest(signed, APP_SECRET)).toThrowError(MetaSignedRequestError);
  });

  it('rejects wrong algorithm', () => {
    const payloadStr = JSON.stringify({ algorithm: 'MD5', user_id: 'u1' });
    const payloadB64 = base64Url(Buffer.from(payloadStr, 'utf8'));
    const sig = createHmac('sha256', APP_SECRET).update(payloadB64).digest();
    const signed = `${base64Url(sig)}.${payloadB64}`;
    expect(() => parseMetaSignedRequest(signed, APP_SECRET)).toThrowError(MetaSignedRequestError);
  });

  it('rejects empty signed_request', () => {
    expect(() => parseMetaSignedRequest('', APP_SECRET)).toThrowError(MetaSignedRequestError);
  });

  it('rejects malformed signed_request (no dot)', () => {
    expect(() => parseMetaSignedRequest('no_dot_here', APP_SECRET)).toThrowError(
      MetaSignedRequestError,
    );
  });
});

describe('appsecretProof', () => {
  it('matches HMAC-SHA256(token, secret) hex', () => {
    const token = 'EAAG0wZCT8k3IBAEXAMPLE';
    const expected = createHmac('sha256', APP_SECRET).update(token).digest('hex');
    expect(appsecretProof(token, APP_SECRET)).toBe(expected);
  });

  it('is deterministic for the same inputs', () => {
    const token = 'abc.def.ghi';
    const first = appsecretProof(token, APP_SECRET);
    const second = appsecretProof(token, APP_SECRET);
    expect(first).toBe(second);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
  });

  it('differs when the secret changes', () => {
    const token = 'same_token';
    const a = appsecretProof(token, 'secret-a');
    const b = appsecretProof(token, 'secret-b');
    expect(a).not.toBe(b);
  });
});
