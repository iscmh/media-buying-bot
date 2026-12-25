/**
 * Polish-31.0.96: regression tests for the kill/scale evaluator's
 * effective_status gate. ACTIVE is the only eligible state. Every
 * other v27.0 effective_status value (PAUSED, DELETED, ARCHIVED,
 * PENDING_REVIEW, DISAPPROVED, PREAPPROVED, PENDING_BILLING_INFO,
 * CAMPAIGN_PAUSED, ADSET_PAUSED, WITH_ISSUES, IN_PROCESS) must be
 * blocked.
 *
 * The evaluator itself lives inside poll-ad-performance.ts (see
 * evaluatePerformance call); the gate is applied in the same
 * function closure. These behavioral tests exercise the shared
 * helper that the poller + the UI both consume, so the two
 * surfaces can't drift.
 */
import { describe, expect, it } from 'vitest';
import {
  ALL_EFFECTIVE_STATUSES,
  isKillEligible,
  isScaleEligible,
} from '../../../apps/web/lib/meta/effective-status';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const POLLER_PATH = resolve(__dirname, '../src/functions/poll-ad-performance.ts');
const POLLER_SRC = readFileSync(POLLER_PATH, 'utf8');

describe('Polish-31.0.96: scale evaluator skips non-ACTIVE effective_status', () => {
  it('ACTIVE passes the gate', () => {
    expect(isScaleEligible('ACTIVE')).toBe(true);
  });

  it.each([
    'PAUSED',
    'DELETED',
    'ARCHIVED',
    'PENDING_REVIEW',
    'DISAPPROVED',
    'PREAPPROVED',
    'PENDING_BILLING_INFO',
    'CAMPAIGN_PAUSED',
    'ADSET_PAUSED',
    'WITH_ISSUES',
    'IN_PROCESS',
  ] as const)('%s is blocked for scale', (status) => {
    expect(isScaleEligible(status)).toBe(false);
  });

  it.each([
    'PAUSED',
    'DISAPPROVED',
    'PENDING_REVIEW',
    'WITH_ISSUES',
    'CAMPAIGN_PAUSED',
    'ADSET_PAUSED',
  ] as const)('%s is blocked for kill — Meta is already not spending', (status) => {
    expect(isKillEligible(status)).toBe(false);
  });

  it('every v27.0 status except ACTIVE is excluded from scale', () => {
    const eligible = ALL_EFFECTIVE_STATUSES.filter((s) => isScaleEligible(s));
    expect(eligible).toEqual(['ACTIVE']);
  });

  it('poller fires meta_ad_scale_skipped_ineffective_status audit event on skip', () => {
    expect(POLLER_SRC).toMatch(/meta_ad_scale_skipped_ineffective_status/);
  });

  it('poller does not call evaluatePerformance when effective_status is non-ACTIVE', () => {
    // The gate returns BEFORE evaluatePerformance in the per-ad
    // closure. If someone moves the gate below the call this
    // regression breaks.
    const match = POLLER_SRC.match(
      /meta_ad_scale_skipped_ineffective_status[\s\S]{0,800}?evaluatePerformance\(/,
    );
    expect(match).not.toBeNull();
    // ...and the skip audit returns early (no evaluator call).
    const skipAndReturn = POLLER_SRC.match(
      /meta_ad_scale_skipped_ineffective_status[\s\S]*?return\s*\{[\s\S]*?skipped_by_effective_status/,
    );
    expect(skipAndReturn).not.toBeNull();
  });
});
