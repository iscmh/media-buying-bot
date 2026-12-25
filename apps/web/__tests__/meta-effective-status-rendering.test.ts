/**
 * Polish-31.0.96: regression tests for the shared effective-status
 * mapping (apps/web/lib/meta/effective-status.ts). Pre-0.96 the UI
 * rendered 'active' for a successfully-launched row even when Meta
 * had the ad PAUSED + DISAPPROVED. These tests pin every v27.0
 * effective_status value to a specific label + variant + source so
 * a regression (e.g. "we deleted the DISAPPROVED branch") fails CI.
 */
import { describe, expect, it } from 'vitest';
import {
  ALL_EFFECTIVE_STATUSES,
  computeDisplayStatus,
  isKillEligible,
  isScaleEligible,
  SCALE_ELIGIBLE_EFFECTIVE_STATUSES,
  summarizeAdReviewFeedback,
} from '../lib/meta/effective-status';

describe('Polish-31.0.96: effective_status → UI chip mapping', () => {
  it('ACTIVE renders green "Active" from effective_status', () => {
    const d = computeDisplayStatus({ dbStatus: 'active', effectiveStatus: 'ACTIVE' });
    expect(d).toEqual({
      label: 'Active',
      variant: 'success',
      source: 'effective_status',
      showsFeedbackHint: false,
    });
  });

  it('DISAPPROVED renders red "Disapproved" — NEVER "active" or "launch failed"', () => {
    // The exact bug Polish-31.0.96 fixes: the test ad was DB.status
    // ='active' (Meta accepted the create) but effective_status =
    // 'DISAPPROVED'. Pre-0.96 this rendered "active"; now it must
    // render destructive "Disapproved" with a feedback hint.
    const d = computeDisplayStatus({
      dbStatus: 'active',
      effectiveStatus: 'DISAPPROVED',
    });
    expect(d.variant).toBe('destructive');
    expect(d.label).toBe('Disapproved');
    expect(d.label).not.toBe('Active');
    expect(d.label).not.toBe('Launch failed');
    expect(d.source).toBe('effective_status');
    expect(d.showsFeedbackHint).toBe(true);
  });

  it('PENDING_REVIEW renders amber "Pending review"', () => {
    const d = computeDisplayStatus({
      dbStatus: 'active',
      effectiveStatus: 'PENDING_REVIEW',
    });
    expect(d.variant).toBe('warning');
    expect(d.label).toBe('Pending review');
    expect(d.showsFeedbackHint).toBe(true);
  });

  it('WITH_ISSUES renders amber "Has issues"', () => {
    const d = computeDisplayStatus({
      dbStatus: 'active',
      effectiveStatus: 'WITH_ISSUES',
    });
    expect(d.variant).toBe('warning');
    expect(d.label).toBe('Has issues');
  });

  it('PAUSED (effective) renders outline "Paused"', () => {
    const d = computeDisplayStatus({ dbStatus: 'active', effectiveStatus: 'PAUSED' });
    expect(d.variant).toBe('outline');
    expect(d.label).toBe('Paused');
  });

  it('CAMPAIGN_PAUSED + ADSET_PAUSED render outline chips', () => {
    expect(
      computeDisplayStatus({ dbStatus: 'active', effectiveStatus: 'CAMPAIGN_PAUSED' }).label,
    ).toBe('Campaign paused');
    expect(
      computeDisplayStatus({ dbStatus: 'active', effectiveStatus: 'ADSET_PAUSED' }).label,
    ).toBe('Ad set paused');
  });

  it('launch_failed (DB) renders destructive "Launch failed" — distinct from Meta effective status', () => {
    const d = computeDisplayStatus({ dbStatus: 'launch_failed', effectiveStatus: null });
    expect(d.variant).toBe('destructive');
    expect(d.label).toBe('Launch failed');
    expect(d.source).toBe('launch_failed');
  });

  it('rejected_by_meta (create-time) renders destructive "Rejected at create" — distinct from DISAPPROVED', () => {
    const d = computeDisplayStatus({
      dbStatus: 'rejected_by_meta',
      effectiveStatus: null,
    });
    expect(d.label).toBe('Rejected at create');
    expect(d.label).not.toBe('Disapproved');
    expect(d.source).toBe('rejected_by_meta');
  });

  it('polling_paused_awaiting_reconnect renders amber "Awaiting reconnect"', () => {
    const d = computeDisplayStatus({
      dbStatus: 'polling_paused_awaiting_reconnect',
      effectiveStatus: null,
    });
    expect(d.variant).toBe('warning');
    expect(d.label).toBe('Awaiting reconnect');
  });

  it('killed (DB) renders destructive "Killed"', () => {
    const d = computeDisplayStatus({ dbStatus: 'killed', effectiveStatus: 'ACTIVE' });
    expect(d.label).toBe('Killed');
    expect(d.variant).toBe('destructive');
  });

  it('legacy pre-0.96 row (dbStatus=active, effective_status=null) does NOT claim green "Active"', () => {
    // This is the critical regression pin: pre-0.96 we rendered a
    // confident green chip just because the launcher wrote
    // status='active'. The new behavior renders "Live (unverified)"
    // in outline so operators know we haven't confirmed Meta's
    // real state.
    const d = computeDisplayStatus({ dbStatus: 'active', effectiveStatus: null });
    expect(d.variant).not.toBe('success');
    expect(d.label).not.toBe('Active');
    expect(d.source).toBe('legacy_active');
  });

  it('every v27.0 effective_status value maps to a defined label', () => {
    for (const status of ALL_EFFECTIVE_STATUSES) {
      const d = computeDisplayStatus({ dbStatus: 'active', effectiveStatus: status });
      expect(typeof d.label).toBe('string');
      expect(d.label.length).toBeGreaterThan(0);
    }
  });

  it('unknown effective_status is rendered verbatim (no color guessing)', () => {
    const d = computeDisplayStatus({
      dbStatus: 'active',
      effectiveStatus: 'SOMETHING_NEW_FROM_META',
    });
    expect(d.label).toBe('SOMETHING_NEW_FROM_META');
    expect(d.variant).toBe('outline');
  });
});

describe('Polish-31.0.96: scale/kill eligibility by effective_status', () => {
  it('only ACTIVE is scale-eligible', () => {
    expect(isScaleEligible('ACTIVE')).toBe(true);
    for (const status of ALL_EFFECTIVE_STATUSES) {
      if (status === 'ACTIVE') continue;
      expect(isScaleEligible(status)).toBe(false);
    }
    expect(SCALE_ELIGIBLE_EFFECTIVE_STATUSES.size).toBe(1);
    expect(SCALE_ELIGIBLE_EFFECTIVE_STATUSES.has('ACTIVE')).toBe(true);
  });

  it('only ACTIVE is kill-eligible — a kill confirm for a paused/disapproved ad is noise', () => {
    expect(isKillEligible('ACTIVE')).toBe(true);
    expect(isKillEligible('PAUSED')).toBe(false);
    expect(isKillEligible('DISAPPROVED')).toBe(false);
    expect(isKillEligible('PENDING_REVIEW')).toBe(false);
    expect(isKillEligible('WITH_ISSUES')).toBe(false);
    expect(isKillEligible('ADSET_PAUSED')).toBe(false);
    expect(isKillEligible('CAMPAIGN_PAUSED')).toBe(false);
    expect(isKillEligible(null)).toBe(false);
    expect(isKillEligible(undefined)).toBe(false);
  });
});

describe('Polish-31.0.96: summarizeAdReviewFeedback', () => {
  it('pulls the first string out of the global shape', () => {
    const s = summarizeAdReviewFeedback({
      global: { body: 'Violates personal attributes policy.' },
    });
    expect(s).toBe('Violates personal attributes policy.');
  });

  it('falls back to placement_specific', () => {
    const s = summarizeAdReviewFeedback({
      placement_specific: { instagram_feed: { body: 'Ad text missing disclaimer.' } },
    });
    expect(s).toBe('Ad text missing disclaimer.');
  });

  it('returns undefined when there is no string content', () => {
    expect(summarizeAdReviewFeedback({})).toBeUndefined();
    expect(summarizeAdReviewFeedback(null)).toBeUndefined();
    expect(summarizeAdReviewFeedback(undefined)).toBeUndefined();
  });
});
