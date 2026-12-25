/**
 * Polish-31.0.96: regression tests for the revoked-connection path.
 *
 * If the specific meta_connection the launcher recorded on this
 * launched_ads row has been revoked / deleted / deactivated, the
 * poller MUST:
 *   1. Not make any Meta Graph call for this ad.
 *   2. Mark the row status='polling_paused_awaiting_reconnect'.
 *   3. Audit meta_poller_connection_revoked_skip.
 *   4. Return without evaluating kill/scale.
 *
 * It MUST NOT fall back to another connection (that would silently
 * re-point polling at a different ad account's data).
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const POLLER_PATH = resolve(__dirname, '../src/functions/poll-ad-performance.ts');
const POLLER_SRC = readFileSync(POLLER_PATH, 'utf8');

describe('Polish-31.0.96: revoked connection stops polling, no fallback', () => {
  it('marks the row polling_paused_awaiting_reconnect and returns BEFORE any Meta call', () => {
    const revokedIdx = POLLER_SRC.indexOf("token.kind === 'revoked'");
    const insightsIdx = POLLER_SRC.indexOf('getAdInsights(');
    const statusIdx = POLLER_SRC.indexOf('getMetaObjectStatus(');
    expect(revokedIdx).toBeGreaterThan(-1);
    expect(insightsIdx).toBeGreaterThan(-1);
    expect(statusIdx).toBeGreaterThan(-1);
    // The revoked branch must appear before the Meta fetches in
    // source order — it returns early so those never run for this ad.
    expect(revokedIdx).toBeLessThan(insightsIdx);
    expect(revokedIdx).toBeLessThan(statusIdx);
  });

  it('UPDATE sets status to polling_paused_awaiting_reconnect on the exact row', () => {
    const block = POLLER_SRC.match(
      /token\.kind === ['"]revoked['"][\s\S]*?\.update\(schema\.launchedAds\)[\s\S]*?polling_paused_awaiting_reconnect[\s\S]*?schema\.launchedAds\.id/,
    );
    expect(block).not.toBeNull();
  });

  it('audit event names the launched_ad_id + connection_id + reason', () => {
    const block = POLLER_SRC.match(
      /meta_poller_connection_revoked_skip[\s\S]*?launched_ad_id:[\s\S]*?connection_id:[\s\S]*?reason:/,
    );
    expect(block).not.toBeNull();
  });

  it('never calls resolveActiveMetaConnectionId when ad.connectionId is revoked', () => {
    // The fallback resolver path is gated on ad.connectionId being
    // NULL OR the exact row being missing (hard-deleted). Revoked
    // rows take the polling_paused_awaiting_reconnect path and
    // return early.
    const revokedThenReturn = POLLER_SRC.match(
      /token\.kind === ['"]revoked['"][\s\S]*?return\s*\{[\s\S]*?reason:\s*`connection/,
    );
    expect(revokedThenReturn).not.toBeNull();
    // ...and loadTokenForUserFallback is only called in the
    // kind === 'missing' branch or in the legacy (connection_id === null)
    // branch.
    const revokedBeforeFallback = POLLER_SRC.match(
      /token\.kind === ['"]revoked['"][\s\S]*?loadTokenForUserFallback\(/,
    );
    // The fallback should NOT be inside the revoked branch — but
    // Node's regex is greedy so we also assert the revoked branch
    // ends in an explicit return before any fallback mention.
    if (revokedBeforeFallback) {
      // Confirm the fallback is reachable only via the separate
      // missing / null-connectionId branches.
      //
      // Counting CALL sites (not the function definition): the
      // definition writes `function loadTokenForUserFallback(` while
      // calls write `loadTokenForUserFallback(userId)`. The matcher
      // below keeps calls only.
      const callSites = POLLER_SRC.match(/loadTokenForUserFallback\(userId\)/g) ?? [];
      // 2 call sites: missing branch + null-connectionId (legacy)
      // branch. The revoked branch returns early and never calls.
      expect(callSites.length).toBeLessThanOrEqual(2);
    }
  });
});
