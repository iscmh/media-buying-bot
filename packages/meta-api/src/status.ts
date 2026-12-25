import { effectiveLaunchMode, type LaunchMode } from './launch';
import { callMeta } from './client';

/**
 * Polish-31.0.96: fetch a Meta object's configured + effective status.
 *
 * Meta Graph API v27.0 tracks two statuses per campaign / ad set / ad:
 *   - `status` (configured_status): what the advertiser set.
 *     Values: ACTIVE, PAUSED, DELETED, ARCHIVED.
 *   - `effective_status`: the result of Meta's review + account state.
 *     Values: ACTIVE, PAUSED, DELETED, ARCHIVED, PENDING_REVIEW,
 *     DISAPPROVED, PREAPPROVED, PENDING_BILLING_INFO, CAMPAIGN_PAUSED,
 *     ADSET_PAUSED, WITH_ISSUES, IN_PROCESS.
 *
 * A PAUSED ad whose creative Meta rejected has
 * effective_status='DISAPPROVED' — exactly the test ad's state
 * (campaign 52654895189820).
 *
 * This helper is used by:
 *   1. The launcher right after every Meta create (campaign / ad set /
 *      ad) so we persist configured_status + effective_status on the
 *      launched_ads row immediately — never leave the DB claiming
 *      "active" when Meta has it PAUSED.
 *   2. The performance poller on every tick so we pick up
 *      effective_status transitions (PENDING_REVIEW → DISAPPROVED after
 *      Meta review, DISAPPROVED → ACTIVE on appeal, etc.).
 *
 * Mock mode returns deterministic PAUSED/PENDING_REVIEW for dev — the
 * launcher just created the object as PAUSED, so configured_status is
 * always PAUSED, and the first review tick defaults to PENDING_REVIEW.
 *
 * Also requests `ad_review_feedback` when `includeAdReviewFeedback` is
 * set (ads only — campaigns / ad sets don't have one). The field may
 * be omitted by Meta even when effective_status is DISAPPROVED; the
 * caller must tolerate undefined.
 */
export interface GetMetaStatusInput {
  userId: string;
  accessToken: string;
  /** The Meta object id — campaign, ad set, or ad. */
  objectId: string;
  mode: LaunchMode;
  /** Polish-31.0.84: forwarded to callMeta for appsecret_proof scoping. */
  connectionMethod?: string | null;
  /**
   * When true, also request `ad_review_feedback`. Set only for ads;
   * campaigns and ad sets return a Graph error for unknown fields.
   */
  includeAdReviewFeedback?: boolean;
}

export interface MetaObjectStatus {
  /** Configured status — ACTIVE / PAUSED / DELETED / ARCHIVED, or null. */
  configuredStatus: string | null;
  /**
   * Effective status — see the v27.0 value list above. Null when Meta
   * omits the field (mock mode may synthesize a value).
   */
  effectiveStatus: string | null;
  /**
   * Polish-31.0.96: Meta's structured ad-review feedback body, when
   * available. Shape: { placement_specific: { ... }, global: { ... } }
   * or a legacy flat shape. We persist the raw JSON so the UI can
   * surface it verbatim.
   */
  adReviewFeedback?: Record<string, unknown>;
}

export interface GetMetaStatusResult {
  ok: boolean;
  status?: MetaObjectStatus;
  dryRun: boolean;
  errorMessage?: string;
}

export async function getMetaObjectStatus(input: GetMetaStatusInput): Promise<GetMetaStatusResult> {
  const effective = effectiveLaunchMode(input.mode);
  const fields = input.includeAdReviewFeedback
    ? 'id,status,effective_status,ad_review_feedback'
    : 'id,status,effective_status';
  const endpoint = `/${input.objectId}?fields=${fields}`;

  if (effective === 'mock') {
    // Deterministic mock. The launcher just created the object as
    // PAUSED; the first review tick is PENDING_REVIEW. Downstream
    // decision engine branches that gate on effective_status === 'ACTIVE'
    // can be exercised end-to-end in dev by setting the configured
    // via a BOT_DRY_RUN override mechanism later.
    return {
      ok: true,
      dryRun: true,
      status: {
        configuredStatus: 'PAUSED',
        effectiveStatus: 'PENDING_REVIEW',
      },
    };
  }

  try {
    const result = await callMeta({
      userId: input.userId,
      endpoint,
      method: 'GET',
      accessToken: input.accessToken,
      connectionMethod: input.connectionMethod ?? null,
    });
    if (result.status < 200 || result.status >= 300) {
      return {
        ok: false,
        dryRun: false,
        errorMessage:
          extractMetaError(result.body) ??
          `Meta GET ${input.objectId} returned HTTP ${result.status}`,
      };
    }
    return { ok: true, dryRun: false, status: parseStatus(result.body) };
  } catch (err) {
    return {
      ok: false,
      dryRun: false,
      errorMessage: err instanceof Error ? err.message : String(err),
    };
  }
}

function parseStatus(body: unknown): MetaObjectStatus {
  if (!body || typeof body !== 'object') {
    return { configuredStatus: null, effectiveStatus: null };
  }
  const obj = body as Record<string, unknown>;
  const configuredStatus = typeof obj['status'] === 'string' ? (obj['status'] as string) : null;
  const effectiveStatus =
    typeof obj['effective_status'] === 'string' ? (obj['effective_status'] as string) : null;
  const feedback = obj['ad_review_feedback'];
  const adReviewFeedback =
    feedback && typeof feedback === 'object' && !Array.isArray(feedback)
      ? (feedback as Record<string, unknown>)
      : undefined;
  return adReviewFeedback !== undefined
    ? { configuredStatus, effectiveStatus, adReviewFeedback }
    : { configuredStatus, effectiveStatus };
}

function extractMetaError(body: unknown): string | undefined {
  if (!body || typeof body !== 'object') return undefined;
  const error = (body as { error?: { message?: string } }).error;
  return typeof error?.message === 'string' ? error.message : undefined;
}
