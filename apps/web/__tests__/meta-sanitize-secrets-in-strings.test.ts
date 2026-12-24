/**
 * Polish-31.0.87 (FIX 8): sanitizeMetaResponse scans WITHIN string
 * values for secret shapes, not just at the key level. This catches
 * tokens Meta sometimes echoes back inside an error message, URL
 * fragment, or stringified JSON blob.
 */
import { describe, expect, it } from 'vitest';
import { sanitizeMetaResponse } from '../lib/meta/sanitize-response';

describe('Polish-31.0.87: sanitizeMetaResponse redacts secrets inside string values', () => {
  it('redacts FB access tokens that start with EAA', () => {
    const body = {
      error: {
        message: 'Invalid token: EAABsbCS1iHgBAN7Zw8ZC20iGeLDnp3XXXXXXXXXXX',
      },
    };
    const out = sanitizeMetaResponse(body) as { error: { message: string } };
    expect(out.error.message).toContain('[REDACTED]');
    expect(out.error.message).not.toContain('EAABsbCS1iHgBAN7Zw8ZC20iGeLDnp3XXXXXXXXXXX');
  });

  it('redacts access_token=... URL fragments embedded in a message', () => {
    const body = {
      debug_info:
        'Request failed: https://graph.facebook.com/me?access_token=ABC123def456&fields=id',
    };
    const out = sanitizeMetaResponse(body) as { debug_info: string };
    expect(out.debug_info).toContain('[REDACTED]');
    expect(out.debug_info).not.toContain('ABC123def456');
  });

  it('redacts appsecret_proof fragments', () => {
    const body = {
      note: 'appsecret_proof=0123456789abcdef0123456789abcdef',
    };
    const out = sanitizeMetaResponse(body) as { note: string };
    expect(out.note).not.toContain('0123456789abcdef0123456789abcdef');
  });

  it('redacts long hex strings that could be an appsecret_proof or a hash', () => {
    const body = {
      trace: 'Computed hmac: fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210',
    };
    const out = sanitizeMetaResponse(body) as { trace: string };
    expect(out.trace).toContain('[REDACTED]');
    expect(out.trace).not.toContain(
      'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210',
    );
  });

  it('redacts input_token=... fragments', () => {
    const body = {
      error: 'input_token=EAA_lots_of_characters_here_that_look_like_a_token',
    };
    const out = sanitizeMetaResponse(body) as { error: string };
    expect(out.error).toContain('[REDACTED]');
    expect(out.error).not.toContain('EAA_lots_of_characters_here_that_look_like_a_token');
  });

  it('redacts client_secret=... fragments', () => {
    const body = {
      trace: 'client_secret=abcdef1234567890',
    };
    const out = sanitizeMetaResponse(body) as { trace: string };
    expect(out.trace).toContain('[REDACTED]');
    expect(out.trace).not.toContain('abcdef1234567890');
  });

  it('applies redaction at ALL string leaves, not just the top level', () => {
    const body = {
      data: [
        {
          error: {
            nested: {
              message: 'token=EAAlookslikeatokenAAAAAAAAAAAAA',
            },
          },
        },
      ],
    };
    const out = sanitizeMetaResponse(body) as {
      data: Array<{ error: { nested: { message: string } } }>;
    };
    expect(out.data[0]!.error.nested.message).toContain('[REDACTED]');
    expect(out.data[0]!.error.nested.message).not.toContain('EAAlookslikeatokenAAAAAAAAAAAAA');
  });

  it('still redacts by key name (back-compat)', () => {
    expect(sanitizeMetaResponse({ access_token: 'anything' })).toEqual({
      access_token: '[REDACTED]',
    });
  });
});
