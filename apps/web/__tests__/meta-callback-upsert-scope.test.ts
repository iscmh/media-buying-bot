/**
 * Polish-31.0.87 (FIX 4): the callback upsert MUST match on the full
 * identity triple (user_id, connection_method='fb_login_business',
 * system_user_id). Matching on userId alone could return a BYOK row or
 * a sibling BISU row, and then the OAuth upsert would clobber it with
 * BISU data from a different system user.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = readFileSync(resolve(__dirname, '../app/api/meta/callback/route.ts'), 'utf8');

describe('Polish-31.0.87: callback upsert is scoped to the BISU identity triple', () => {
  it('findExistingBisuConnection filters by userId + connection_method + system_user_id', () => {
    expect(SRC).toMatch(/eq\(schema\.metaConnections\.userId,\s*userId\)/);
    expect(SRC).toMatch(/eq\(schema\.metaConnections\.connectionMethod,\s*'fb_login_business'\)/);
    expect(SRC).toMatch(/eq\(schema\.metaConnections\.systemUserId,\s*systemUserId\)/);
    expect(SRC).toMatch(/isNull\(schema\.metaConnections\.deletedAt\)/);
  });

  it('returns null when systemUserId is missing (never matches on userId alone)', () => {
    expect(SRC).toMatch(/if\s*\(!systemUserId\)\s*return\s+null/);
  });

  it('the upsert uses findExistingBisuConnection, not a userId-only query', () => {
    // Confirm the callback source resolves `existing` via the scoped
    // helper rather than inline-querying by userId alone.
    expect(SRC).toMatch(/const\s+existing\s*=\s*await\s+findExistingBisuConnection/);
  });

  it('no residual userId-only lookup on meta_connections in the callback route', () => {
    // The pre-0.87 callback did:
    //   where: and(eq(userId, user.id), isNull(deletedAt))
    // That pattern must be gone. Polish-31.0.88 adds a second helper
    // for the USER-OAuth path that scopes by (userId, connectionMethod,
    // fbUserId) — accept either systemUserId (BISU) or fbUserId
    // (USER-OAuth), always paired with connectionMethod.
    const andClauses = SRC.match(/db\.query\.metaConnections\.findFirst\(\{[\s\S]*?\}\)/g) ?? [];
    for (const clause of andClauses) {
      if (clause.includes('metaConnections.userId')) {
        expect(clause).toMatch(/metaConnections\.connectionMethod/);
        expect(clause).toMatch(/metaConnections\.systemUserId|metaConnections\.fbUserId/);
      }
    }
  });

  it('insert path uses connectionMethod: fb_login_business', () => {
    expect(SRC).toMatch(/connectionMethod:\s*'fb_login_business'\s*as\s*const/);
  });

  it('insert path stores debugData.user_id as systemUserId', () => {
    expect(SRC).toMatch(/systemUserId:\s*debugData\.user_id\s*\?\?/);
  });
});
