/**
 * Polish-31.0.88 (FIX 7): the 6-hourly expiry monitor must warn
 * (fire telegram/notify.requested) for meta_connections whose
 * token_expires_at is within the next 7 days — and ONLY those,
 * and NOT duplicate the ping within 24h for the same connection.
 *
 * Shape test — behavior is verified end-to-end in staged QA.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = readFileSync(
  resolve(__dirname, '../src/functions/meta-token-expiry-monitor.ts'),
  'utf8',
);

describe('Polish-31.0.88: metaTokenExpiryMonitor cron', () => {
  it('runs every 6 hours (cron expression 0 */6 * * *)', () => {
    expect(SRC).toMatch(/cron:\s*['"]0 \*\/6 \* \* \*['"]/);
  });

  it('filters by [now, now + 7d] on tokenExpiresAt', () => {
    expect(SRC).toMatch(/7\s*\*\s*24\s*\*\s*60\s*\*\s*60\s*\*\s*1000/);
    expect(SRC).toMatch(/lt\(schema\.metaConnections\.tokenExpiresAt,\s*horizon\)/);
    expect(SRC).toMatch(/gt\(schema\.metaConnections\.tokenExpiresAt,\s*now\)/);
  });

  it('excludes revoked / deleted connections', () => {
    expect(SRC).toMatch(/isNull\(schema\.metaConnections\.deletedAt\)/);
    expect(SRC).toMatch(/isNull\(schema\.metaConnections\.revokedAt\)/);
  });

  it('fires telegram/notify.requested with the reconnect URL', () => {
    expect(SRC).toMatch(/telegram\/notify\.requested/);
    expect(SRC).toMatch(/app\.ads-bot\.com\/settings\/connections\?tab=meta/);
  });

  it('skips a second ping within 24h for the same connection (per-row audit check)', () => {
    expect(SRC).toMatch(/meta_token_expiry_warned/);
    expect(SRC).toMatch(/interval '24 hours'/);
  });

  it('does NOT auto-revoke — warnings only', () => {
    // The whole module must not write `revokedAt` — revoke is callMeta's
    // job when a real request actually fails.
    expect(SRC).not.toMatch(/revokedAt:\s*new Date/);
  });
});
