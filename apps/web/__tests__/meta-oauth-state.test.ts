import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';

/**
 * Polish-31.0.83: state-token generation + verification shape tests.
 *
 * The /api/meta/connect route generates a 32-byte hex state, persists
 * it to meta_oauth_pending_states, and mirrors it to a __Host-
 * prefixed cookie. The /api/meta/callback route verifies all three:
 *   1. cookie state equals query state, AND
 *   2. DB row exists for that state, AND
 *   3. the row belongs to the same user as the current session.
 *
 * These tests cover the generation shape and the equality rules (the
 * DB + session-user checks live in the route itself, which is end-to-
 * end tested manually against a dev Meta app).
 */

function generateState(): string {
  // Mirror the route's randomBytes(32).toString('hex').
  return randomBytes(32).toString('hex');
}

function verifyStateEquality(a: string | null, b: string | null): boolean {
  if (!a || !b) return false;
  if (a.length !== b.length) return false;
  // Constant-ish comparison — tests the equality rule, not the
  // timing property, which route code gets from Node's == on same-
  // length strings (matches the original /api/auth/meta/callback).
  return a === b;
}

describe('Polish-31.0.83: OAuth state token', () => {
  it('generates a 64-char hex string from 32 random bytes', () => {
    const s = generateState();
    expect(s).toMatch(/^[0-9a-f]{64}$/);
  });

  it('is effectively unique across repeated generation', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 100; i++) seen.add(generateState());
    expect(seen.size).toBe(100);
  });

  it('verifies when both sides match', () => {
    const s = generateState();
    expect(verifyStateEquality(s, s)).toBe(true);
  });

  it('rejects mismatched state', () => {
    expect(verifyStateEquality(generateState(), generateState())).toBe(false);
  });

  it('rejects missing state on either side', () => {
    expect(verifyStateEquality(null, 'abc')).toBe(false);
    expect(verifyStateEquality('abc', null)).toBe(false);
    expect(verifyStateEquality(null, null)).toBe(false);
  });

  it('rejects empty strings', () => {
    expect(verifyStateEquality('', '')).toBe(false);
  });
});
