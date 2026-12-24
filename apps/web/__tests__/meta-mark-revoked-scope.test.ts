/**
 * Polish-31.0.87 (FIX 3): markConnectionRevoked MUST operate on a
 * specific connectionId, never on a userId alone. A BISU OAuth failure
 * can revoke the BISU row that failed — but it must never touch a
 * sibling BYOK row on the same user.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = readFileSync(resolve(__dirname, '../app/api/meta/callback/route.ts'), 'utf8');

describe('Polish-31.0.87: markConnectionRevoked is scoped to a specific connectionId', () => {
  it('takes { connectionId, revokeReason } in its signature', () => {
    expect(SRC).toMatch(
      /async function markConnectionRevoked\(args:\s*\{\s*connectionId:\s*string;\s*revokeReason:\s*string;?\s*\}/,
    );
  });

  it('WHERE clause filters by metaConnections.id, not userId', () => {
    expect(SRC).toMatch(/\.where\(eq\(schema\.metaConnections\.id,\s*args\.connectionId\)\)/);
  });

  it('does NOT filter by userId anywhere in markConnectionRevoked', () => {
    // Pull the markConnectionRevoked function body out of the source
    // and verify no userId filter remains.
    const bodyStart = SRC.indexOf('async function markConnectionRevoked');
    const bodyEnd = SRC.indexOf('\n}\n', bodyStart);
    expect(bodyStart).toBeGreaterThan(-1);
    expect(bodyEnd).toBeGreaterThan(bodyStart);
    const body = SRC.slice(bodyStart, bodyEnd);
    expect(body).not.toMatch(/metaConnections\.userId/);
    expect(body).not.toMatch(/args\.userId/);
  });

  it('every call site passes a connectionId, never a raw userId', () => {
    // Grep every `markConnectionRevoked({ ... })` call. None may pass
    // `userId:` as a field of the args object.
    const callRe = /markConnectionRevoked\(\{[^}]*\}\)/g;
    const calls = SRC.match(callRe) ?? [];
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      expect(call).not.toMatch(/userId:/);
      expect(call).toMatch(/connectionId:/);
    }
  });

  it('callback guards every revoke with an existing-row lookup', () => {
    // The pattern we enforce is:
    //   const existing = await findExistingBisuConnection(user.id, debugData.user_id);
    //   if (existing) { await markConnectionRevoked({ connectionId: existing.id, ... }); }
    expect(SRC).toMatch(/findExistingBisuConnection\(user\.id,\s*debugData\.user_id\)/);
    expect(SRC).toMatch(/if\s*\(existing\)\s*\{[\s\S]*?markConnectionRevoked/);
  });
});
