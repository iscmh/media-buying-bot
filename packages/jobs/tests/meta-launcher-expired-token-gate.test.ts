/**
 * Polish-31.0.88 (FIX 7): the launcher precheck must refuse a launch
 * with a NonRetriableError when the Meta connection's
 * token_expires_at is in the past OR within one hour of now. The
 * refusal fires BEFORE any Meta call.
 *
 * Shape test — behavior is verified end-to-end in staged QA.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = readFileSync(resolve(__dirname, '../src/functions/meta-ad-launcher.ts'), 'utf8');

describe('Polish-31.0.88: meta-ad-launcher expired-token gate', () => {
  it('reads tokenExpiresAt from the meta_connections row', () => {
    expect(SRC).toMatch(/tokenExpiresAt:\s*true/);
  });

  it('throws NonRetriableError when token is past expiry or within 1h', () => {
    expect(SRC).toMatch(
      /metaConn\.tokenExpiresAt\.getTime\(\)\s*-\s*Date\.now\(\)\s*<=\s*60\s*\*\s*60\s*\*\s*1000/,
    );
    expect(SRC).toMatch(/Ad launch blocked:\s*Meta token expired or imminently expiring/);
  });

  it('expiry gate fires BEFORE create-shared-campaign', () => {
    const throwIdx = SRC.indexOf('Meta token expired or imminently expiring');
    const createIdx = SRC.indexOf('create-shared-campaign');
    expect(throwIdx).toBeGreaterThan(-1);
    expect(createIdx).toBeGreaterThan(throwIdx);
  });

  it('is gated to live mode only (not dry-run / mock)', () => {
    // Polish-31.0.92: the gate moved into loadAndVerifyLaunchConnection.
    // Mock-mode launches early-return BEFORE the expiry check:
    //   if (input.effectiveMode !== 'live') return metaConn;
    const idx = SRC.indexOf('Meta token expired or imminently expiring');
    const before = SRC.slice(Math.max(0, idx - 400), idx);
    expect(before).toMatch(/effectiveMode\s*!==\s*'live'/);
  });
});
