/**
 * Polish-31.0.91: the "No Facebook Pages on your Meta connection"
 * regression at launch. With leftover active BYOK rows alongside a
 * fresh fb_login_user_oauth row, a plain
 * `findFirst(userId, status='active')` could land on the BYOK row
 * (pages=NULL) even though the OAuth row carried the pages. Both
 * launch validators (server action + REST route) must route through
 * resolveActiveMetaConnectionId, which prefers OAuth rows.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

// Polish-31.0.92: the resolver moved into @mbb/db so the Inngest
// launcher can share it. The web file now re-exports from there.
const RESOLVER = readFileSync(
  resolve(__dirname, '../../../packages/db/src/meta-connection-resolver.ts'),
  'utf8',
);
const WEB_RESOLVER = readFileSync(resolve(__dirname, '../lib/meta/active-connection.ts'), 'utf8');
const RUNS_ACTIONS = readFileSync(resolve(__dirname, '../app/runs/[id]/actions.ts'), 'utf8');
const LAUNCHES_ROUTE = readFileSync(resolve(__dirname, '../app/api/v1/launches/route.ts'), 'utf8');

describe('Polish-31.0.91: resolveActiveMetaConnectionId is OAuth-preferring', () => {
  it('scopes to status=active + non-deleted + non-revoked', () => {
    expect(RESOLVER).toMatch(/eq\(schema\.metaConnections\.status,\s*'active'\)/);
    expect(RESOLVER).toMatch(/isNull\(schema\.metaConnections\.deletedAt\)/);
    expect(RESOLVER).toMatch(/isNull\(schema\.metaConnections\.revokedAt\)/);
  });

  it('orders by createdAt DESC so the newest row wins on ties', () => {
    expect(RESOLVER).toMatch(/desc\(schema\.metaConnections\.createdAt\)/);
  });

  it('prefers fb_login_user_oauth and fb_login_business over BYOK', () => {
    expect(RESOLVER).toMatch(/fb_login_user_oauth/);
    expect(RESOLVER).toMatch(/fb_login_business/);
    // The resolver computes `oauth = rows.find(... OAUTH_METHODS ...)`
    // and only falls back to the first row (newest) when none is OAuth.
    expect(RESOLVER).toMatch(/const\s+oauth\s*=\s*rows\.find/);
    expect(RESOLVER).toMatch(/const\s+chosen\s*=\s*oauth\s*\?\?\s*rows\[0\]/);
  });

  it('exports OAUTH_METHODS and isOauthMethod for shared use', () => {
    expect(RESOLVER).toMatch(/export const OAUTH_METHODS\b/);
    expect(RESOLVER).toMatch(/export function isOauthMethod\b/);
    // Polish-31.0.92: the web file now re-exports the same symbols
    // so apps/web imports keep working without touching @mbb/db
    // directly.
    expect(WEB_RESOLVER).toMatch(/OAUTH_METHODS/);
    expect(WEB_RESOLVER).toMatch(/isOauthMethod/);
    expect(WEB_RESOLVER).toMatch(/resolveActiveMetaConnectionId/);
  });
});

describe('Polish-31.0.91: launch validators route through the resolver', () => {
  it('runs/[id]/actions.ts calls resolveActiveMetaConnectionId before reading pages', () => {
    expect(RUNS_ACTIONS).toMatch(
      /import\s*\{\s*resolveActiveMetaConnectionId\s*\}\s*from\s*'@\/lib\/meta\/active-connection'/,
    );
    // Both the refresh-pages writer and the launch validator must
    // call the resolver; there should be at least two usages.
    const usages = RUNS_ACTIONS.match(/resolveActiveMetaConnectionId\(/g) ?? [];
    expect(usages.length).toBeGreaterThanOrEqual(2);
  });

  it('apps/web/app/api/v1/launches/route.ts calls resolveActiveMetaConnectionId', () => {
    expect(LAUNCHES_ROUTE).toMatch(
      /import\s*\{\s*resolveActiveMetaConnectionId\s*\}\s*from\s*'@\/lib\/meta\/active-connection'/,
    );
    expect(LAUNCHES_ROUTE).toMatch(/resolveActiveMetaConnectionId\(/);
  });

  it('runs/[id]/actions.ts no longer reads pages with a bare userId+status query', () => {
    // The pre-0.91 shape was
    //   where: and(eq(userId, user.id), eq(status, 'active')), columns: { pages: true }
    // That pattern must be gone from the launch validator. We check
    // the file no longer contains a findFirst that selects `pages`
    // AND filters on `userId` without going through an id lookup.
    const findFirsts =
      RUNS_ACTIONS.match(/db\.query\.metaConnections\.findFirst\(\{[\s\S]*?\}\)/g) ?? [];
    for (const clause of findFirsts) {
      if (/pages:\s*true/.test(clause)) {
        // Only acceptable pages-reading shape now: eq(id, active.id).
        expect(clause).toMatch(/metaConnections\.id/);
        expect(clause).not.toMatch(/metaConnections\.userId/);
      }
    }
  });

  it('api/v1/launches/route.ts no longer reads pages with a bare userId+status query', () => {
    const findFirsts =
      LAUNCHES_ROUTE.match(/db\.query\.metaConnections\.findFirst\(\{[\s\S]*?\}\)/g) ?? [];
    for (const clause of findFirsts) {
      if (/pages:\s*true/.test(clause)) {
        expect(clause).toMatch(/metaConnections\.id/);
        expect(clause).not.toMatch(/metaConnections\.userId/);
      }
    }
  });
});
