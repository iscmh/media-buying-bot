import { Inngest } from 'inngest';

/**
 * Single Inngest client. Served from apps/web at /api/inngest (Vercel) and
 * also from apps/bot at /inngest (Railway) so jobs can run on either.
 */
export const inngest = new Inngest({
  id: 'media-buying-bot',
  // eventKey: process.env.INNGEST_EVENT_KEY,  // picked up automatically
});

/** Strongly-typed event names. Add new events here, then `inngest.send({...})`. */
export type Events = {
  'meta/launch.requested': {
    data: {
      userId: string;
      generationJobId: string;
      /**
       * Polish-31.0.92: the explicit meta_connections.id resolved by
       * the dispatching validator via resolveActiveMetaConnectionId.
       * The launcher loads this exact row (not a sibling) so the
       * validator and the background worker always operate on the
       * same connection. Nullable for legacy events dispatched before
       * 31.0.92 — the launcher falls back to the resolver + audits.
       */
      connectionId?: string | null;
      // Phase 4b additions — caller's choice; the worker still
      // honors BOT_DRY_RUN as the kill switch. Older callers that
      // omit these get full backwards-compat ('mock' default).
      mode?: 'mock' | 'live';
      pageId?: string;
      offerUrl?: string;
      targetingCountries?: string[];
      ageMin?: number;
      ageMax?: number;
      perAdBudgetUsd?: number;
      // Polish-28.4.0 Commit 98: full launch config from the launch UI.
      // Every field optional — the worker falls back to the pre-98
      // hardcoded defaults / user_settings values when unset.
      campaignName?: string;
      campaignObjective?: string;
      specialAdCategories?: string[];
      budgetOptimizationEnabled?: boolean;
      campaignDailyBudgetUsd?: number;
      optimizationGoal?: string;
      /** Polish-28.4.1 Commit 99: 'advantage_plus' | 'manual'. */
      placementType?: string;
      billingEvent?: string;
      bidStrategy?: string;
      bidAmountUsd?: number;
      startTime?: string;
      endTime?: string;
      locales?: number[];
      includedCustomAudienceIds?: string[];
      excludedCustomAudienceIds?: string[];
      publisherPlatforms?: string[];
      facebookPositions?: string[];
      instagramPositions?: string[];
      audienceNetworkPositions?: string[];
      messengerPositions?: string[];
      pixelId?: string;
      customEventType?: string;
      callToActionType?: string;
      /** Polish-28.4.4 Commit 102: always-explicit Advantage Audience toggle. */
      advantageAudienceEnabled?: boolean;
    };
  };
  'performance/poll.scheduled': {
    data: { userId: string; adSetId: string; hourMark: number };
  };
  /** Phase 5: cron-triggered full poll across active launched_ads. */
  'performance/poll.tick': { data: Record<string, never> };
  /**
   * Phase 5: the bot callback handler dispatches this when the user
   * taps Confirm / Skip on a Telegram inline-keyboard prompt. The job
   * loads the pending_approvals row, validates ownership, executes
   * the Meta pause/scale (live or mock), and stamps the launched_ads
   * confirmed_at + counter.
   */
  'approval/decision.received': {
    data: { approvalId: string; decision: 'confirm' | 'skip' };
  };
  'kill_scale/evaluate.requested': {
    data: { userId: string; adId: string };
  };
  'generation/job.requested': {
    data: { userId: string; generationJobId: string };
  };
  // Phase 3a: split job pipeline. Static jobs go straight to
  // generation/static.requested; UGC jobs first hit analyze (Gemini Vision
  // deconstruction in 3b; mock JSON in 3a) then fan out to ugc.requested.
  'generation/analyze.requested': {
    data: { userId: string; jobId: string; mode: 'mock' | 'live' };
  };
  'generation/static.requested': {
    data: { userId: string; jobId: string; mode: 'mock' | 'live' };
  };
  'generation/ugc.requested': {
    data: { userId: string; jobId: string; mode: 'mock' | 'live' };
  };
  // Polish-20: unified video-variant worker — reads model_id +
  // provider_id from job.metadata and dispatches through the
  // descriptor-driven kie-video client (Seedance 1.5 Pro / Kling 3.0
  // Standard / Seedance 2 at launch).
  'generation/video-variant.requested': {
    data: { userId: string; jobId: string; mode: 'mock' | 'live' };
  };
  // Polish-6: Sora 2 single-shot pipeline.
  'generation/sora.requested': {
    data: { userId: string; jobId: string; mode: 'mock' | 'live' };
  };
  // Polish-6: Nano Banana static image pipeline.
  'generation/nano-banana.requested': {
    data: { userId: string; jobId: string; mode: 'mock' | 'live' };
  };
  // Polish-23 Commit 3: Higgsfield Soul + kie.ai Veo 3.1 Lite worker.
  'generation/polish23-veo-lite.requested': {
    data: { userId: string; jobId: string; mode: 'mock' | 'live' };
  };
  // Polish-25 Commit 2: MakeUGC pre-cast avatar UGC ad worker.
  'generation/polish25-makeugc.requested': {
    data: { userId: string; jobId: string; mode: 'mock' | 'live' };
  };
  // Polish-25.3 Commit 18b: OpenAI gpt-image-2 static ad worker.
  'generation/static-openai.requested': {
    data: { userId: string; jobId: string; mode: 'mock' | 'live' };
  };
  // Polish-25 Commit 7: on-demand trigger for the enriched avatar
  // index refresh. Nightly cron does the same work with empty
  // event.data — the manual path here lets the operator force an
  // immediate cycle without waiting for 3am UTC. `forceAll` re-
  // analyzes every row (not just new + >7d stale), useful after a
  // vision-prompt update.
  'makeugc/avatar-index.refresh.requested': {
    data: { userId?: string; forceAll?: boolean };
  };
  'summary/daily.requested': {
    data: { userId: string; date: string };
  };
  'telegram/notify.requested': {
    data: {
      userId: string;
      message: string;
      requiresApproval?: boolean;
      /**
       * Phase 5: inline-keyboard buttons. Each row is an array of
       * { text, callback_data } pairs. callback_data is what the bot
       * receives in callback_query — typically `approve:<approvalId>:<decision>`.
       */
      inlineButtons?: Array<Array<{ text: string; callbackData: string }>>;
    };
  };
  'token/expiry_check.scheduled': { data: Record<string, never> };
  'suspicious_activity/check.scheduled': { data: { userId: string } };
  // Polish-31.0.83: Meta Platform Data deletion request.
  'meta/data-deletion.requested': {
    data: {
      /** Meta's app-scoped user id from the signed_request payload. */
      metaUserId: string;
      /** Hex confirmation code echoed back to Meta + stored for audit. */
      confirmationCode: string;
    };
  };
};
