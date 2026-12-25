/**
 * Polish-31.0.96: shared mapping from Meta `effective_status` (Graph
 * API v27.0) to UI chip label + color variant, plus a small helper
 * that merges the DB-side launch status (dry_run / active / rejected
 * / launch_failed / killed / paused / archived /
 * polling_paused_awaiting_reconnect) with Meta's effective status so
 * callers get ONE piece of truth to render.
 *
 * Why it lives here
 * -----------------
 * The /launched page and the Telegram notifier previously both
 * computed display state inline, and the launched page in particular
 * was rendering 'active' for a PAUSED + DISAPPROVED ad — the exact
 * bug Polish-31.0.96 fixes. One mapping, one semantics. If the UI
 * says "Active", Meta says ACTIVE.
 *
 * Meta's effective_status values (v27.0):
 *   ACTIVE, PAUSED, DELETED, ARCHIVED, PENDING_REVIEW, DISAPPROVED,
 *   PREAPPROVED, PENDING_BILLING_INFO, CAMPAIGN_PAUSED, ADSET_PAUSED,
 *   WITH_ISSUES, IN_PROCESS.
 */

export type DisplayStatusVariant = 'success' | 'destructive' | 'warning' | 'outline';

export interface DisplayStatus {
  label: string;
  variant: DisplayStatusVariant;
  /** Source of the signal — useful for "why does this chip look this way?" tooltips. */
  source:
    | 'effective_status'
    | 'launch_failed'
    | 'rejected_by_meta'
    | 'killed'
    | 'paused'
    | 'archived'
    | 'dry_run'
    | 'polling_paused'
    | 'legacy_active'
    | 'unknown';
  /**
   * True when the UI should offer an expanded view with
   * ad_review_feedback (DISAPPROVED, WITH_ISSUES, PENDING_REVIEW).
   */
  showsFeedbackHint: boolean;
}

export type EffectiveStatus =
  | 'ACTIVE'
  | 'PAUSED'
  | 'DELETED'
  | 'ARCHIVED'
  | 'PENDING_REVIEW'
  | 'DISAPPROVED'
  | 'PREAPPROVED'
  | 'PENDING_BILLING_INFO'
  | 'CAMPAIGN_PAUSED'
  | 'ADSET_PAUSED'
  | 'WITH_ISSUES'
  | 'IN_PROCESS';

export const ALL_EFFECTIVE_STATUSES: readonly EffectiveStatus[] = [
  'ACTIVE',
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
] as const;

/**
 * Only ACTIVE is eligible for scale evaluation in Polish-31.0.96 —
 * the kill/scale evaluator reads this list. A scale for a PAUSED,
 * PENDING_REVIEW, DISAPPROVED, or WITH_ISSUES ad is a no-op on
 * Meta's side (nothing is spending) and a noisy false-positive on
 * the operator's side.
 */
export const SCALE_ELIGIBLE_EFFECTIVE_STATUSES = new Set<EffectiveStatus>(['ACTIVE']);

/** Terminal-ish; the evaluator should also skip kill prompts for these. */
export const KILL_SUPPRESS_EFFECTIVE_STATUSES = new Set<string>([
  'PAUSED',
  'DELETED',
  'ARCHIVED',
  'CAMPAIGN_PAUSED',
  'ADSET_PAUSED',
  'DISAPPROVED',
  'PENDING_REVIEW',
  'PREAPPROVED',
  'PENDING_BILLING_INFO',
  'WITH_ISSUES',
  'IN_PROCESS',
]);

export function isScaleEligible(effectiveStatus: string | null | undefined): boolean {
  if (!effectiveStatus) return false;
  return SCALE_ELIGIBLE_EFFECTIVE_STATUSES.has(effectiveStatus as EffectiveStatus);
}

export function isKillEligible(effectiveStatus: string | null | undefined): boolean {
  if (!effectiveStatus) return false;
  // Only ACTIVE spends; a kill recommendation for anything else is
  // asking the user to confirm pausing an already-paused ad.
  return effectiveStatus === 'ACTIVE';
}

/**
 * Build the UI chip for a launched_ads row.
 *
 * Precedence (highest wins):
 *   1. Launch failure (DB status = launch_failed) — distinct from
 *      Meta's effective status.
 *   2. Rejected by Meta at CREATE time (rejected_by_meta) — the row
 *      never got a Meta id.
 *   3. Killed by the operator in our app.
 *   4. polling_paused_awaiting_reconnect — Meta connection revoked.
 *   5. archived (operator-hidden).
 *   6. dry_run (BOT_DRY_RUN session).
 *   7. effective_status from Meta (post-launch truth).
 *   8. Legacy pre-0.96 rows with no effective_status: fall back to
 *      the launch-time `status` column, computing an "Active"-style
 *      chip because that's what pre-0.96 really stored.
 */
export function computeDisplayStatus(input: {
  dbStatus: string | null;
  effectiveStatus: string | null;
}): DisplayStatus {
  const { dbStatus, effectiveStatus } = input;

  if (dbStatus === 'launch_failed') {
    return {
      label: 'Launch failed',
      variant: 'destructive',
      source: 'launch_failed',
      showsFeedbackHint: false,
    };
  }
  if (dbStatus === 'rejected_by_meta') {
    return {
      label: 'Rejected at create',
      variant: 'destructive',
      source: 'rejected_by_meta',
      showsFeedbackHint: false,
    };
  }
  if (dbStatus === 'killed') {
    return {
      label: 'Killed',
      variant: 'destructive',
      source: 'killed',
      showsFeedbackHint: false,
    };
  }
  if (dbStatus === 'polling_paused_awaiting_reconnect') {
    return {
      label: 'Awaiting reconnect',
      variant: 'warning',
      source: 'polling_paused',
      showsFeedbackHint: false,
    };
  }
  if (dbStatus === 'archived') {
    return {
      label: 'Archived',
      variant: 'outline',
      source: 'archived',
      showsFeedbackHint: false,
    };
  }
  if (dbStatus === 'paused') {
    return {
      label: 'Paused',
      variant: 'outline',
      source: 'paused',
      showsFeedbackHint: false,
    };
  }
  if (dbStatus === 'dry_run') {
    return {
      label: 'Dry run',
      variant: 'outline',
      source: 'dry_run',
      showsFeedbackHint: false,
    };
  }

  // Meta's effective status is the primary signal from here on.
  if (effectiveStatus) {
    return mapEffectiveStatus(effectiveStatus);
  }

  // Legacy pre-0.96 row: we don't know Meta's real state. Reflect
  // that honestly — this is NOT a confident "Active." The row at
  // least reached a successful Meta create, so the launcher wrote
  // 'active'; we show 'Live (unverified)' in outline to avoid the
  // pre-0.96 bug of claiming green when Meta had it DISAPPROVED.
  if (dbStatus === 'active') {
    return {
      label: 'Live (unverified)',
      variant: 'outline',
      source: 'legacy_active',
      showsFeedbackHint: false,
    };
  }

  return {
    label: dbStatus ?? 'Unknown',
    variant: 'outline',
    source: 'unknown',
    showsFeedbackHint: false,
  };
}

function mapEffectiveStatus(effectiveStatus: string): DisplayStatus {
  switch (effectiveStatus) {
    case 'ACTIVE':
      return {
        label: 'Active',
        variant: 'success',
        source: 'effective_status',
        showsFeedbackHint: false,
      };
    case 'PAUSED':
      return {
        label: 'Paused',
        variant: 'outline',
        source: 'effective_status',
        showsFeedbackHint: false,
      };
    case 'PENDING_REVIEW':
      return {
        label: 'Pending review',
        variant: 'warning',
        source: 'effective_status',
        showsFeedbackHint: true,
      };
    case 'PREAPPROVED':
      return {
        label: 'Pre-approved',
        variant: 'warning',
        source: 'effective_status',
        showsFeedbackHint: true,
      };
    case 'DISAPPROVED':
      return {
        label: 'Disapproved',
        variant: 'destructive',
        source: 'effective_status',
        showsFeedbackHint: true,
      };
    case 'WITH_ISSUES':
      return {
        label: 'Has issues',
        variant: 'warning',
        source: 'effective_status',
        showsFeedbackHint: true,
      };
    case 'IN_PROCESS':
      return {
        label: 'In process',
        variant: 'warning',
        source: 'effective_status',
        showsFeedbackHint: false,
      };
    case 'PENDING_BILLING_INFO':
      return {
        label: 'Pending billing',
        variant: 'warning',
        source: 'effective_status',
        showsFeedbackHint: false,
      };
    case 'CAMPAIGN_PAUSED':
      return {
        label: 'Campaign paused',
        variant: 'outline',
        source: 'effective_status',
        showsFeedbackHint: false,
      };
    case 'ADSET_PAUSED':
      return {
        label: 'Ad set paused',
        variant: 'outline',
        source: 'effective_status',
        showsFeedbackHint: false,
      };
    case 'DELETED':
      return {
        label: 'Deleted',
        variant: 'outline',
        source: 'effective_status',
        showsFeedbackHint: false,
      };
    case 'ARCHIVED':
      return {
        label: 'Archived',
        variant: 'outline',
        source: 'effective_status',
        showsFeedbackHint: false,
      };
    default:
      // Unknown — render verbatim rather than guessing color.
      return {
        label: effectiveStatus,
        variant: 'outline',
        source: 'unknown',
        showsFeedbackHint: false,
      };
  }
}

/**
 * Compact Telegram copy for a DISAPPROVED / WITH_ISSUES transition.
 * The poller fires this via sendTelegramAlert so the same semantic
 * mapping covers in-app chips and out-of-app pings.
 */
export function buildEffectiveStatusTelegramMessage(input: {
  variantId: string;
  newEffectiveStatus: string;
  previousEffectiveStatus: string | null;
  adReviewFeedbackSummary?: string;
}): string {
  const display = mapEffectiveStatus(input.newEffectiveStatus);
  const from =
    input.previousEffectiveStatus && input.previousEffectiveStatus !== input.newEffectiveStatus
      ? ` (was ${input.previousEffectiveStatus})`
      : '';
  const feedback = input.adReviewFeedbackSummary
    ? `\nMeta feedback: ${input.adReviewFeedbackSummary}`
    : '';
  return (
    `⚠️ Ad ${input.variantId.slice(0, 8)} is now ${display.label}${from}.` +
    feedback +
    `\nOpen /launched for details.`
  );
}

/**
 * Best-effort one-liner from Meta's ad_review_feedback blob. The
 * shape varies by Meta API version and feedback type (global vs
 * placement-specific). We pull whatever text we can find; the raw
 * blob is still persisted so the UI can render the full structure.
 */
export function summarizeAdReviewFeedback(
  feedback: Record<string, unknown> | null | undefined,
): string | undefined {
  if (!feedback || typeof feedback !== 'object') return undefined;
  // Try the common Meta shapes in order.
  const global = feedback['global'];
  if (global && typeof global === 'object') {
    const entries = Object.entries(global as Record<string, unknown>);
    const first = entries.find(([, v]) => typeof v === 'string');
    if (first) return String(first[1]);
  }
  const placement = feedback['placement_specific'];
  if (placement && typeof placement === 'object') {
    for (const p of Object.values(placement as Record<string, unknown>)) {
      if (p && typeof p === 'object') {
        const entries = Object.entries(p as Record<string, unknown>);
        const first = entries.find(([, v]) => typeof v === 'string');
        if (first) return String(first[1]);
      }
    }
  }
  // Legacy flat shape: just concatenate stringy values.
  const flat = Object.entries(feedback).filter(([, v]) => typeof v === 'string');
  if (flat.length > 0) return String(flat[0]![1]);
  return undefined;
}
