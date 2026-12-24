/**
 * Polish-31.0.86: sanitizeMetaResponse() redacts keys that may carry
 * secrets (token, secret, proof) in any casing, at any depth.
 */
import { describe, expect, it } from 'vitest';
import { sanitizeMetaResponse } from '../lib/meta/sanitize-response';

describe('sanitizeMetaResponse', () => {
  it('redacts top-level token keys', () => {
    expect(sanitizeMetaResponse({ access_token: 'abc' })).toEqual({ access_token: '[REDACTED]' });
  });

  it('is case-insensitive', () => {
    expect(sanitizeMetaResponse({ AccessToken: 'x', APP_SECRET: 'y' })).toEqual({
      AccessToken: '[REDACTED]',
      APP_SECRET: '[REDACTED]',
    });
  });

  it('redacts nested occurrences', () => {
    expect(
      sanitizeMetaResponse({ error: { message: 'bad', fbtrace_id: 'abc', secret_key: 'xyz' } }),
    ).toEqual({ error: { message: 'bad', fbtrace_id: 'abc', secret_key: '[REDACTED]' } });
  });

  it('redacts appsecret_proof', () => {
    expect(sanitizeMetaResponse({ appsecret_proof: 'deadbeef' })).toEqual({
      appsecret_proof: '[REDACTED]',
    });
  });

  it('truncates very long strings', () => {
    const long = 'a'.repeat(5000);
    const out = sanitizeMetaResponse({ message: long }) as { message: string };
    expect(out.message.length).toBeLessThan(long.length);
    expect(out.message.endsWith('[truncated]')).toBe(true);
  });

  it('leaves arrays intact', () => {
    expect(sanitizeMetaResponse({ data: [{ id: '1' }, { id: '2' }] })).toEqual({
      data: [{ id: '1' }, { id: '2' }],
    });
  });

  it('does not mutate the input', () => {
    const input = { token: 'x' };
    sanitizeMetaResponse(input);
    expect(input).toEqual({ token: 'x' });
  });
});
