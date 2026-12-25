/**
 * Polish-31.0.96: regression tests for the performance poller's
 * effective_status sync + DISAPPROVED Telegram alert path.
 *
 * Pre-0.96 the poller only fetched insights. Effective_status
 * transitions (PENDING_REVIEW → DISAPPROVED, etc.) never made it
 * onto the row and never pinged the operator. These source-level
 * pins lock the sync + alert in.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const POLLER_PATH = resolve(__dirname, '../src/functions/poll-ad-performance.ts');
const POLLER_SRC = readFileSync(POLLER_PATH, 'utf8');

describe('Polish-31.0.96: poller syncs effective_status', () => {
  it('imports getMetaObjectStatus from @mbb/meta-api', () => {
    expect(POLLER_SRC).toMatch(/getMetaObjectStatus[\s\S]*?from\s+['"]@mbb\/meta-api['"]/);
  });

  it('calls getMetaObjectStatus per-ad, with includeAdReviewFeedback=true', () => {
    expect(POLLER_SRC).toMatch(
      /getMetaObjectStatus\(\s*{[\s\S]*?objectId:\s*ad\.metaAdId[\s\S]*?includeAdReviewFeedback:\s*true/,
    );
  });

  it('writes effectiveStatus to launched_ads when the fetch succeeded', () => {
    expect(POLLER_SRC).toMatch(/effectiveStatus:\s*currentEffectiveStatus/);
  });

  it('writes configuredStatus to launched_ads when the fetch succeeded', () => {
    expect(POLLER_SRC).toMatch(/configuredStatus:\s*currentConfiguredStatus/);
  });

  it('logs meta_ad_effective_status_changed on a transition', () => {
    expect(POLLER_SRC).toMatch(/meta_ad_effective_status_changed/);
  });

  it('fires a telegram ping on DISAPPROVED / WITH_ISSUES transition', () => {
    const block = POLLER_SRC.match(
      /currentEffectiveStatus === ['"]DISAPPROVED['"][\s\S]*?step\.sendEvent\(['"]effective-status-alert/,
    );
    expect(block).not.toBeNull();
    expect(POLLER_SRC).toMatch(/currentEffectiveStatus === ['"]WITH_ISSUES['"]/);
    // Uses the rejection alert category so quiet hours / category
    // disables apply the same as for create-time rejections.
    expect(POLLER_SRC).toMatch(/alertCategory:\s*['"]rejection_alerts_enabled['"]/);
  });

  it('attaches ad_review_feedback summary to the telegram ping when available', () => {
    expect(POLLER_SRC).toMatch(/summarizeMetaFeedback\(/);
  });

  it('reads previous effective_status from the row so the transition check is correct', () => {
    expect(POLLER_SRC).toMatch(/effectiveStatus:\s*true,/);
    expect(POLLER_SRC).toMatch(/previousEffectiveStatus\s*=\s*ad\.effectiveStatus/);
  });
});

describe('Polish-31.0.96: poller gates scale/kill on effective_status === ACTIVE', () => {
  it('fires meta_ad_scale_skipped_ineffective_status when non-ACTIVE', () => {
    expect(POLLER_SRC).toMatch(/meta_ad_scale_skipped_ineffective_status/);
  });

  it('short-circuits BEFORE calling evaluatePerformance for non-ACTIVE', () => {
    // The skip branch returns early with skipped_by_effective_status
    // ABOVE the evaluatePerformance call — confirming the kill/scale
    // engine never sees a PAUSED / DISAPPROVED ad.
    const skipIdx = POLLER_SRC.indexOf('skipped_by_effective_status');
    const evalIdx = POLLER_SRC.indexOf('evaluatePerformance(');
    expect(skipIdx).toBeGreaterThan(-1);
    expect(evalIdx).toBeGreaterThan(-1);
    expect(skipIdx).toBeLessThan(evalIdx);
  });

  it('allows legacy (null effective_status) rows a one-cycle grace so ops are not frozen out by the migration', () => {
    expect(POLLER_SRC).toMatch(/isLegacyNullEffective/);
  });
});
