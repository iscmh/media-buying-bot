/**
 * Polish-31.0.96: regression tests for the performance poller's
 * explicit-connectionId scoping. Mirrors the Polish-31.0.92 pattern
 * on the launcher side.
 *
 * Pre-0.96 the poller called loadTokenForUser(userId) which looked
 * up "the user's active meta_connection" — which can resolve to a
 * DIFFERENT row than the launcher used for this ad (BYOK + OAuth
 * coexistence, or a reconnect after the launch). The result was
 * insights fetched from one ad account and polled against a
 * different one. These source-level pins lock the connection-scope
 * behavior in.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const POLLER_PATH = resolve(__dirname, '../src/functions/poll-ad-performance.ts');
const POLLER_SRC = readFileSync(POLLER_PATH, 'utf8');

describe('Polish-31.0.96: poller uses explicit connectionId', () => {
  it('selects connection_id from launched_ads in the ripe-ad query', () => {
    expect(POLLER_SRC).toMatch(/connectionId:\s*true,/);
  });

  it('calls loadTokenForConnectionId with ad.connectionId when present', () => {
    expect(POLLER_SRC).toMatch(/loadTokenForConnectionId\(\s*ad\.connectionId/);
  });

  it('does NOT reuse a legacy loadTokenForUser(userId) under the old name', () => {
    // Pre-0.96 helper that resolved "the user's active connection"
    // regardless of what the launcher used is gone.
    expect(POLLER_SRC).not.toMatch(/function\s+loadTokenForUser\s*\(/);
  });

  it('refuses to fall back to another connection when ad.connectionId is revoked — marks the row', () => {
    const revokedBranch = POLLER_SRC.match(
      /token\.kind === ['"]revoked['"][\s\S]*?polling_paused_awaiting_reconnect/,
    );
    expect(revokedBranch).not.toBeNull();
  });

  it('fires meta_poller_connection_revoked_skip audit event on revoked', () => {
    expect(POLLER_SRC).toMatch(/meta_poller_connection_revoked_skip/);
  });

  it('legacy (ad.connectionId == null) rows fall back to resolveActiveMetaConnectionId with audit event', () => {
    expect(POLLER_SRC).toMatch(/meta_poller_legacy_row_no_connection_id/);
    expect(POLLER_SRC).toMatch(/loadTokenForUserFallback/);
  });

  it('loadTokenForUserFallback uses resolveActiveMetaConnectionId — same resolver as the launcher', () => {
    expect(POLLER_SRC).toMatch(
      /function\s+loadTokenForUserFallback[\s\S]*?resolveActiveMetaConnectionId\(/,
    );
  });

  it('loadTokenForConnectionId returns revoked for revokedAt / deletedAt / non-active status', () => {
    const fn = POLLER_SRC.match(/async function loadTokenForConnectionId[\s\S]*?^}$/m);
    expect(fn).not.toBeNull();
    expect(fn![0]).toMatch(/metaConn\.revokedAt/);
    expect(fn![0]).toMatch(/metaConn\.deletedAt/);
    expect(fn![0]).toMatch(/metaConn\.status !==\s*['"]active['"]/);
  });
});
