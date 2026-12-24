/**
 * Polish-31.0.87 (FIX 7): normalizeAdAccountId absorbs Meta's
 * 'act_123' vs '123' inconsistency so storage and comparison always
 * use the 'act_' prefixed form.
 */
import { describe, expect, it } from 'vitest';
import { normalizeAdAccountId, stripActPrefix } from '../lib/meta/account-id';

describe('Polish-31.0.87: normalizeAdAccountId', () => {
  it('prefixes a numeric string with act_', () => {
    expect(normalizeAdAccountId('123')).toBe('act_123');
  });

  it('prefixes a plain number with act_', () => {
    expect(normalizeAdAccountId(123)).toBe('act_123');
  });

  it('leaves an already-prefixed id alone', () => {
    expect(normalizeAdAccountId('act_456')).toBe('act_456');
  });

  it('trims surrounding whitespace before testing the shape', () => {
    expect(normalizeAdAccountId('  789  ')).toBe('act_789');
    expect(normalizeAdAccountId('  act_789  ')).toBe('act_789');
  });

  it('throws on a non-numeric, non-prefixed value', () => {
    expect(() => normalizeAdAccountId('invalid')).toThrow(/Invalid ad account ID shape/);
    expect(() => normalizeAdAccountId('')).toThrow(/Invalid ad account ID shape/);
    expect(() => normalizeAdAccountId('abc123')).toThrow(/Invalid ad account ID shape/);
  });
});

describe('Polish-31.0.87: stripActPrefix', () => {
  it('removes a leading act_', () => {
    expect(stripActPrefix('act_123')).toBe('123');
  });

  it('leaves a bare numeric id alone', () => {
    expect(stripActPrefix('456')).toBe('456');
  });
});
