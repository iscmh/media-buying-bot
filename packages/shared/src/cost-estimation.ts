/**
 * Pure-function cost estimation for AI generation jobs.
 *
 * Drives both the client-side live estimator (display in the request UI as
 * the operator changes count + provider) and the server-side guard (writes
 * estimated_cost_usd to generation_jobs before the Inngest job runs).
 *
 * Pricing assumptions are documented per-line and pinned by tests. They
 * reflect Phase 3a-era public pricing (May 2025); Phase 3b should re-pin
 * before live calls go out.
 *
 * IMPORTANT: this module is pure (no env, no DB, no I/O) so it can run on
 * client AND server without bundler complaints. Don't add imports beyond
 * the type-only import below.
 */

import {
  MODEL_PROVIDER_CONFIGS,
  VIDEO_MODELS,
  computeSegmentCountForModel,
  getDefaultProviderForModel,
  getModelProviderConfig,
  getVideoModel,
  type VideoModelId,
  type VideoProviderId,
} from './video-models';

export type ConceptType = 'static' | 'ugc';
export type UgcVideoProvider = 'kie_ai' | 'heygen' | 'arcads';
// Polish-20 Commit 4: cinematic_voiceover format retired with the
// legacy Kling + ElevenLabs pipeline. avatar_talking_head is the
// only remaining format enum member (HeyGen avatar mode).
export type CreativeFormat = 'avatar_talking_head';

/**
 * Per-output prices in USD. Keep in sync with the comments in
 * apps/web/app/concepts/[id]/generate (where the breakdown is shown to
 * the operator) and the test suite.
 */
const PRICING = {
  // Static path: Gemini Image (image gen) + Claude (copy refinement) +
  // Gemini Vision one-shot reference analysis at the start of the job.
  staticImagePerVariantUsd: 0.04,
  staticCopyPerVariantUsd: 0.02,
  staticReferenceAnalysisUsd: 0.05,

  // UGC path: Gemini Vision one-shot, then Claude prompt refinement per
  // variant, then provider video gen per variant.
  ugcVisionAnalysisUsd: 0.1,
  ugcPromptRefinementPerVariantUsd: 0.05,
  ugcVideoPerVariantUsd: {
    kie_ai: 1.5, // Sora 2 15s clip estimate
    heygen: 0.3,
    arcads: 0.5,
  } satisfies Record<UgcVideoProvider, number>,

  // Polish-6: Sora 2 single-shot via Kie.ai
  soraPerVariantUsd: 1.5,
  soraPromptUsd: 0.05,
  // Polish-6: Nano Banana static image
  nanoBananaPerVariantUsd: 0.04,
  nanoBananaClaudeUsd: 0.02,
  // Polish-23 Commit 1: Higgsfield Soul via WaveSpeedAI + kie.ai
  // Veo 3.1 Lite. ONE Soul reference per BATCH (not per variant)
  // — the same PNG URL is threaded into every 8s Veo clip so
  // the character stays locked across the composite. Veo Lite
  // runs 35 credits × $0.005/credit at 1080p × 8 clips per 60s
  // = $1.40 per 60s ad (BCH's math). Higgsfield Soul at `high`
  // ($0.23/run) buys the locked-character-detail advantage the
  // operator explicitly requested. Batches larger than one
  // variant reuse the Soul reference — cost line lists the
  // batch-fixed items as `1 ×`.
  polish23HiggsfieldSoulHighUsdPerRun: 0.23,
  polish23HiggsfieldSoulMediumUsdPerRun: 0.09,
  polish23NanoBananaSeedUsd: 0.04,
  polish23ClaudeScriptUsd: 0.02,
  polish23VeoLite1080pUsdPerClip: 0.175,
  polish23VeoClipSeconds: 8,
  polish23ReplicateConcatUsd: 0.15,

  // Polish-25.3 Commit 18b + 18b-hotfix: OpenAI gpt-image-2
  // static-ad pipeline. Verified July 2026 pricing at 1024x1024:
  //   High:   $0.211/image
  //   Medium: $0.053/image
  //   Low:    $0.006/image
  // Plus a Claude copy rewrite (~$0.02/variant) that generates the
  // headline + primary text variations fed into the image edit.
  //
  // Constants mirror packages/ai-providers/src/openai-image-client.ts
  // — OPENAI_GPT_IMAGE_2_*_USD_PER_IMAGE. Kept duplicated here rather
  // than imported because @mbb/shared cannot depend on
  // @mbb/ai-providers (would circle the dep graph). Any change here
  // MUST land alongside the mirror constants in one commit.
  //
  // 18b-hotfix drift correction: Low was $0.02 (~3.3× too high),
  // Medium was $0.05, High was $0.20. Real pricing verified against
  // OpenAI's current pricing page.
  openaiStaticClaudeUsd: 0.02,
  openaiStaticImageHighUsd: 0.211,
  openaiStaticImageMediumUsd: 0.053,
  openaiStaticImageLowUsd: 0.006,
} as const;

/**
 * Polish-25.3 Commit 18b: quality tier for the OpenAI static-ad
 * pipeline. Mirrored from the ai-providers client's
 * OpenaiImageQuality union — kept as a plain string union here so
 * @mbb/shared has zero runtime imports from @mbb/ai-providers
 * (see PRICING comment above).
 */
export type OpenaiStaticImageQuality = 'low' | 'medium' | 'high';

export interface CostBreakdownItem {
  item: string;
  cost: number;
}

export interface CostEstimate {
  estimateUsd: number;
  breakdown: CostBreakdownItem[];
}

// Polish-6: pipeline-level cost estimation. These map to the routed
// pipelines from pipeline-router.ts. When pipeline is set, it takes
// precedence over format + provider.
export type PipelineType =
  | 'heygen_avatar_talking_head'
  | 'sora_2_single_shot'
  | 'nano_banana_static_image'
  // Polish-23 Commit 1: Higgsfield Soul via WaveSpeedAI + kie.ai
  // Veo 3.1 Lite 1080p × 8 clips per 60s composite. Reserved
  // here so the estimator + descriptor + form pickers stay in
  // lockstep before Commit 3 wires the worker.
  | 'polish23_higgsfield_veo_lite'
  // Polish-25 Commit 2: MakeUGC pre-cast avatar UGC ad. Single
  // video output ($0.0495 per 60s @ API Starter tier — 20-50x
  // cheaper than Polish-23/24). Character consistency guaranteed
  // via pre-cast avatar library.
  | 'polish25_makeugc'
  // Polish-25.3 Commit 18b: OpenAI gpt-image-2 static ad.
  // Reference-image-anchored via /v1/images/edits — user uploads a
  // winning static image, Claude rewrites overlay copy, OpenAI
  // edits the image to match. Quality tier drives per-image cost
  // (low/medium/high), defaults to medium ($0.05) to match Instant
  // UGC per-variant economics.
  | 'static_openai_image'
  // Polish-26 Commit 61: HeyGen v3 PAYG pre-cast avatar UGC ad.
  // Replaces Polish-25 MakeUGC as the primary managed Instant UGC
  // backend. Avatar V default engine bills per-second ($0.05/sec
  // = $1.50 per 30s video). Higher per-video cost than MakeUGC's
  // $0.05 but the per-second model + real webhook support + 500+
  // native avatar library makes it the sustainable primary.
  | 'polish26_heygen'
  // Polish-28.0.0 Commit 64: BYOK-only cloned-UGC pipeline —
  // Nano Banana Pro character clone + ElevenLabs Instant Voice
  // Clone + HeyGen Avatar IV image-to-video lip-sync. Users pay
  // direct via BYOK; platform variable cost = $0. Per-30s BYOK
  // cost ~$2.23 (Avatar IV 1080p dominates at ~$2.00).
  | 'polish28_clone_ugc'
  // Polish-28.3.0 Commit 85: variations mode. Per-job Claude
  // generates N distinct personas + N script variations from the
  // source ad; each variant renders as a fresh Nano Banana character
  // + matched HeyGen voice + HeyGen native TTS. Meta A/B testing
  // pattern: launch 5-10 distinct spokespeople all pitching the same
  // offer to measure which demographic converts. Drops Replicate
  // BYOK — no source-frame extraction needed since characters are
  // generated fresh from persona text.
  | 'polish28_variations_ugc'
  // Polish-29.0.6 Commit 115: credit-backed Seedance via useapi.net →
  // Dreamina. First credits-mode pipeline; platform reserves 40 credits
  // ($0.80 at $0.02/credit) up front, consumes on success, refunds on
  // failure. Retail equivalent ~$4.50 per Seedance 2.5 clip → ~82%
  // user-facing savings vs direct Dreamina API. See
  // seedance-credit-flow.ts + generate-polish29-seedance.ts.
  | 'polish29_seedance'
  // Polish-29.0.10 Commit 119: credit-backed multi-clip Seedance
  // VARIATIONS. Feed a winning creative → Claude batches N distinct
  // persona+script pairs → each variant renders as Nano Banana
  // character PNG + M ~8s Seedance clips (image ref locked, prompt
  // persona-locked) → Replicate ffmpeg concat → one composite per
  // variant matching source ad length. First credit-backed pipeline
  // that mirrors the polish28_variations_ugc shape but pays the
  // video render in credits instead of HeyGen BYOK.
  | 'polish29_seedance_variations'
  // Polish-29.0.37 Commit 146: Google Flow / Omni 1.1 Flash variations.
  // Same value prop as polish29_seedance_variations (feed winning ad,
  // get N cloned-character variations) but the render chain is
  // fundamentally different + 20-30× cheaper: 1 Nano Banana 2 Lite
  // still (0 Flow credits) → 1 Omni seed clip using that still as both
  // startImage + endImage (7 credits) → M V2V extends inheriting the
  // seed's voice+motion+framing (20 credits each) → server-side
  // Google Flow concat (0 credits). Full 10s ad ≈ 47 Flow credits ≈
  // $0.47 at Ultra tier vs $6-14 for the same length in Seedance.
  | 'polish30_omni_variations'
  // Polish-30.0.0 Commit 172: HeyGen Video 1.0 UGC variations.
  // The convergence pipeline — ONE API call per clip. Built on MiniMax
  // H3, post-trained by HeyGen. Nano Banana Pro char still → N × HeyGen
  // Video 1.0 reference_to_video clips (8s each, scene + subject + sound
  // + lip-sync in one pass) → local ffmpeg trim+concat → composite.
  // Promo pricing $0.01/sec through October 2026 → ~$0.08 per 8s clip.
  | 'polish31_heygen_video'
  // Polish-31.0.73: VidLab Wan 4 Preview. The user-facing UGC pipeline.
  // VidLab's unified Creator UGC API — platform key (VIDLAB_API_KEY) so
  // users don't need BYOK for the render. ~$2.19 per 60s ad (ugc-image-1
  // start frame + chunked wan-4-preview clips + trim+concat).
  | 'polish32_vidlab_wan_4_preview';

export interface EstimateInput {
  conceptType: ConceptType;
  variantCount: number;
  /** UGC-only. Ignored for static. */
  provider?: UgcVideoProvider;
  /** Retained enum member: 'avatar_talking_head' (HeyGen). */
  format?: CreativeFormat;
  /** Polish-6: pipeline-level cost. Overrides format + provider when set. */
  pipeline?: PipelineType;
  /**
   * Polish-12.1: target dialogue duration in seconds. Passed through
   * to the descriptor-driven estimateByVideoModel path when
   * videoModelId is set; ignored by the surviving legacy branches
   * (heygen / sora / nano-banana all have flat per-variant pricing).
   */
  estimatedDurationSeconds?: number;
  /**
   * Polish-14.1: actual source video duration in seconds, detected
   * client-side from the uploaded creative. Wins over
   * estimatedDurationSeconds when present so the form's upfront cost
   * preview matches what the worker actually generates. Missing →
   * falls back to estimatedDurationSeconds → 30s default.
   */
  sourceDurationSeconds?: number;
  /**
   * Polish-20: descriptor-driven cost path. When present, wins over
   * `pipeline` / `provider` / `format` — the estimator hits the
   * (modelId × providerId) ModelProviderConfig for its per-second
   * price and segment math. The form uses this exclusively from
   * Polish-20 onward; legacy branches (Kling Avatar v2, Omni Flash,
   * etc.) are retained through Commit 4 removal.
   */
  videoModelId?: VideoModelId;
  videoProviderId?: VideoProviderId;
  /**
   * Polish-25.3 Commit 18b: quality tier for the OpenAI static-ad
   * pipeline. Only consulted when pipeline === 'static_openai_image';
   * ignored elsewhere. Defaults to 'medium' when omitted so the
   * preview number is stable across form re-mounts before the user
   * touches the quality selector.
   */
  openaiStaticQuality?: OpenaiStaticImageQuality;
}

export function estimateGenerationCost(input: EstimateInput): CostEstimate {
  const { conceptType, variantCount } = input;
  const breakdown: CostBreakdownItem[] = [];

  // Polish-20: descriptor-driven path wins over legacy pipeline branches.
  // When Commit 3+4 remove the legacy pipelines, all UGC callers will
  // route through here.
  if (input.videoModelId) {
    return estimateByVideoModel({
      modelId: input.videoModelId,
      // Default provider = cheapest live provider for the model. Polish-20
      // launch: always kie.ai (only live provider). Polish-21+ callers
      // that let the user pick pass providerId explicitly.
      providerId: input.videoProviderId ?? getDefaultProviderForModel(input.videoModelId)?.id,
      variantCount,
      // Polish-14.1: sourceDurationSeconds wins over estimatedDurationSeconds.
      targetSeconds: input.sourceDurationSeconds ?? input.estimatedDurationSeconds,
    });
  }

  // Polish-9.4: pipeline drives provider. Server call sites (the create-
  // job action) and clients that only know the picked pipeline can
  // omit `provider` — we derive it from the descriptor. Legacy callers
  // that pass only `provider` still work via the else-branch below.
  const effectiveProvider: UgcVideoProvider | undefined =
    input.provider ?? providerFromPipeline(input.pipeline);

  // Polish-6: pipeline-level estimation takes precedence when set.
  if (input.pipeline) {
    // Polish-14.1: sourceDurationSeconds wins over estimatedDurationSeconds.
    return estimateByPipeline(
      input.pipeline,
      variantCount,
      input.sourceDurationSeconds ?? input.estimatedDurationSeconds,
      // Polish-25.3 Commit 18b: quality tier passed through only for
      // the static-openai branch; other branches ignore it.
      input.openaiStaticQuality,
    );
  }

  if (conceptType === 'static') {
    breakdown.push({
      item: `Image generation (${variantCount} × $${PRICING.staticImagePerVariantUsd.toFixed(2)})`,
      cost: round4(variantCount * PRICING.staticImagePerVariantUsd),
    });
    breakdown.push({
      item: `Copy refinement (${variantCount} × $${PRICING.staticCopyPerVariantUsd.toFixed(2)})`,
      cost: round4(variantCount * PRICING.staticCopyPerVariantUsd),
    });
    breakdown.push({
      item: 'Reference analysis (one-shot)',
      cost: PRICING.staticReferenceAnalysisUsd,
    });
  } else {
    // Polish-9.4: throw only when BOTH provider AND pipeline are missing.
    // The pipeline branch up top already returned, so reaching here with
    // a pipeline value would mean a pipeline we don't have a UGC-video
    // unit price for — defensive guard for that edge too.
    if (!effectiveProvider) {
      throw new Error('UGC cost estimate requires a provider.');
    }
    const videoUnit = PRICING.ugcVideoPerVariantUsd[effectiveProvider];
    breakdown.push({
      item: 'Vision analysis (one-shot)',
      cost: PRICING.ugcVisionAnalysisUsd,
    });
    breakdown.push({
      item: `Prompt refinement (${variantCount} × $${PRICING.ugcPromptRefinementPerVariantUsd.toFixed(2)})`,
      cost: round4(variantCount * PRICING.ugcPromptRefinementPerVariantUsd),
    });
    breakdown.push({
      item: `${labelForProvider(effectiveProvider)} video gen (${variantCount} × $${videoUnit.toFixed(2)})`,
      cost: round4(variantCount * videoUnit),
    });
  }

  const estimateUsd = round4(breakdown.reduce((sum, b) => sum + b.cost, 0));
  return { estimateUsd, breakdown };
}

/**
 * Polish-9.4: map a PipelineType to its corresponding UgcVideoProvider
 * when one exists. Used by estimateGenerationCost to derive provider
 * when a caller passes only pipeline. Inlined here (rather than imported
 * from pipeline-descriptors.ts) to avoid a circular module dependency
 * — pipeline-descriptors imports PipelineType FROM this file.
 *
 * Note: only heygen_avatar_talking_head maps to a value that exists in
 * the legacy UgcVideoProvider enum. kling/sora/gemini pipelines hit the
 * estimateByPipeline branch first and never reach the UGC-provider
 * fallback, so they're intentionally not mapped here.
 */
function providerFromPipeline(pipeline: PipelineType | undefined): UgcVideoProvider | undefined {
  if (pipeline === 'heygen_avatar_talking_head') return 'heygen';
  return undefined;
}

export function labelForProvider(provider: UgcVideoProvider): string {
  switch (provider) {
    case 'kie_ai':
      return 'Kie.ai (Sora 2)';
    case 'heygen':
      return 'HeyGen';
    case 'arcads':
      return 'Arcads';
  }
}

function estimateByPipeline(
  pipeline: PipelineType,
  variantCount: number,
  estimatedDurationSeconds: number | undefined,
  openaiStaticQuality: OpenaiStaticImageQuality | undefined,
): CostEstimate {
  // Polish-26 Commit 61: HeyGen v3 branch reads this — a 30-sec
  // hook costs half a 60-sec hook. Legacy branches ignore it (flat
  // per-variant pricing).
  const targetSecondsHint = estimatedDurationSeconds;
  const breakdown: CostBreakdownItem[] = [];
  switch (pipeline) {
    case 'heygen_avatar_talking_head': {
      const videoUnit = PRICING.ugcVideoPerVariantUsd.heygen;
      breakdown.push({ item: 'Vision analysis', cost: PRICING.ugcVisionAnalysisUsd });
      breakdown.push({
        item: `Prompt refinement (${variantCount} × $${PRICING.ugcPromptRefinementPerVariantUsd.toFixed(2)})`,
        cost: round4(variantCount * PRICING.ugcPromptRefinementPerVariantUsd),
      });
      breakdown.push({
        item: `HeyGen video (${variantCount} × $${videoUnit.toFixed(2)})`,
        cost: round4(variantCount * videoUnit),
      });
      break;
    }
    case 'sora_2_single_shot':
      breakdown.push({
        item: `Sora prompt (${variantCount} × $${PRICING.soraPromptUsd.toFixed(2)})`,
        cost: round4(variantCount * PRICING.soraPromptUsd),
      });
      breakdown.push({
        item: `Sora 2 video (${variantCount} × $${PRICING.soraPerVariantUsd.toFixed(2)})`,
        cost: round4(variantCount * PRICING.soraPerVariantUsd),
      });
      break;
    case 'nano_banana_static_image':
      breakdown.push({
        item: `Claude descriptions (${variantCount} × $${PRICING.nanoBananaClaudeUsd.toFixed(2)})`,
        cost: round4(variantCount * PRICING.nanoBananaClaudeUsd),
      });
      breakdown.push({
        item: `Gemini images (${variantCount} × $${PRICING.nanoBananaPerVariantUsd.toFixed(2)})`,
        cost: round4(variantCount * PRICING.nanoBananaPerVariantUsd),
      });
      break;
    case 'polish23_higgsfield_veo_lite': {
      // Polish-23 pipeline: ONE Higgsfield Soul reference PNG per
      // BATCH (not per variant) — same reference URL fed into
      // every Veo 3.1 Lite clip's imageUrls[0] so the character
      // stays locked across the composite.
      //
      //   Nano Banana seed (batch-fixed)          $0.04
      //   Higgsfield Soul high (batch-fixed)      $0.23
      //   Claude ad-spec × variantCount           $0.02 × N
      //   Veo Lite × ceil(target/8) × variantCount $0.175 × clips × N
      //   Replicate concat × variantCount         $0.15 × N
      //
      // 1 variant × 60s = $1.84 = $0.04 + $0.23 + $0.02 + $1.40 + $0.15.
      // BCH's $1.40 anchor lands on the Veo-only line.
      const target = estimatedDurationSeconds ?? 60;
      const clipCount = Math.max(1, Math.ceil(target / PRICING.polish23VeoClipSeconds));
      const veoPerVariant = round4(clipCount * PRICING.polish23VeoLite1080pUsdPerClip);
      breakdown.push({
        item: `Nano Banana 2 seed image (1 × $${PRICING.polish23NanoBananaSeedUsd.toFixed(2)})`,
        cost: PRICING.polish23NanoBananaSeedUsd,
      });
      breakdown.push({
        item: `Higgsfield Soul reference (high, 1 × $${PRICING.polish23HiggsfieldSoulHighUsdPerRun.toFixed(2)})`,
        cost: PRICING.polish23HiggsfieldSoulHighUsdPerRun,
      });
      breakdown.push({
        item: `Claude ad-spec (${variantCount} × $${PRICING.polish23ClaudeScriptUsd.toFixed(2)})`,
        cost: round4(variantCount * PRICING.polish23ClaudeScriptUsd),
      });
      breakdown.push({
        item: `Veo 3.1 Lite 1080p (${clipCount} clips × $${PRICING.polish23VeoLite1080pUsdPerClip.toFixed(3)}, ${variantCount} variants)`,
        cost: round4(variantCount * veoPerVariant),
      });
      breakdown.push({
        item: `Replicate ffmpeg-concat (${variantCount} × $${PRICING.polish23ReplicateConcatUsd.toFixed(2)})`,
        cost: round4(variantCount * PRICING.polish23ReplicateConcatUsd),
      });
      break;
    }
    case 'static_openai_image': {
      // Polish-25.3 Commit 18b: OpenAI gpt-image-2 static-ad
      // pipeline. Per-variant cost = Claude copy rewrite + one
      // OpenAI image edit. Quality tier drives the per-image
      // cost (low/medium/high). Defaults to medium ($0.05) —
      // matches the Instant UGC per-variant target.
      const q: OpenaiStaticImageQuality = openaiStaticQuality ?? 'medium';
      const perImage =
        q === 'high'
          ? PRICING.openaiStaticImageHighUsd
          : q === 'low'
            ? PRICING.openaiStaticImageLowUsd
            : PRICING.openaiStaticImageMediumUsd;
      breakdown.push({
        item: `Claude copy rewrite (${variantCount} × $${PRICING.openaiStaticClaudeUsd.toFixed(2)})`,
        cost: round4(variantCount * PRICING.openaiStaticClaudeUsd),
      });
      breakdown.push({
        item: `OpenAI gpt-image-2 ${q} (${variantCount} × $${perImage.toFixed(2)})`,
        cost: round4(variantCount * perImage),
      });
      break;
    }
    case 'polish25_makeugc': {
      // Polish-25 pipeline: single MakeUGC video per variant at
      // API Starter tier ($99/mo / 2000 credits = $0.0495/video).
      // Plus a tiny Claude condenser call (~$0.02) that rewrites
      // the source vision analysis into the ≤1500-char monologue.
      //
      //   Claude script condenser × variantCount   $0.02 × N
      //   MakeUGC video × variantCount             $0.0495 × N
      //
      // 1 variant × 60s = ~$0.07 total. 20-50x cheaper than
      // Polish-23 which spends ~$1.84 per 60s ad.
      const CLAUDE_CONDENSER_USD = 0.02;
      const MAKEUGC_STARTER_USD_PER_VIDEO = 99 / 2000; // $0.0495
      breakdown.push({
        item: `Claude script condenser (${variantCount} × $${CLAUDE_CONDENSER_USD.toFixed(2)})`,
        cost: round4(variantCount * CLAUDE_CONDENSER_USD),
      });
      breakdown.push({
        item: `Instant UGC pre-cast avatar video (${variantCount} × $${MAKEUGC_STARTER_USD_PER_VIDEO.toFixed(4)})`,
        cost: round4(variantCount * MAKEUGC_STARTER_USD_PER_VIDEO),
      });
      break;
    }
    case 'polish26_heygen': {
      // Polish-26.0.1 Commit 61.1 hotfix: HeyGen retail rate.
      //
      // HeyGen retail rate. Real cost may vary based on avatar tier
      // returned by API (Avatar IV standard vs V premium). Verify
      // against first HeyGen billing invoice.
      //
      // Public-pricing-page rate (heygen.com/pricing):
      //   Avatar video (standard): $0.50/min = $0.00833/sec
      //   Avatar video (extended): $1.00/min                ← documented, not used
      //   Effect video:            $1.30/video
      //
      // Commit 61 originally quoted $0.05/sec (Avatar IV Photo Avatar
      // rate from HeyGen's developer help-center per-engine table) —
      // 6× what the public pricing page shows. The operator flipped
      // us to the public rate on Commit 61.1 pending a first-invoice
      // true-up. See estimateHeygenVideoCostUsd()'s comment in
      // packages/ai-providers/src/heygen-v3-client.ts for the full
      // reconciliation plan.
      //
      //   Claude script condenser × variantCount   $0.02 × N
      //   HeyGen standard × variantCount           $0.25 × N (@ 30s)
      //
      // Duplicated constants (rather than imported from @mbb/ai-
      // providers) because @mbb/shared cannot depend on that package
      // without circling the dep graph — same rule the polish25 branch
      // above follows for MakeUGC constants.
      const CLAUDE_CONDENSER_USD = 0.02;
      const HEYGEN_STANDARD_USD_PER_SECOND = 0.5 / 60; // $0.00833/sec = $0.25/30s
      const targetSeconds = targetSecondsHint ?? 30;
      const perVideoUsd = HEYGEN_STANDARD_USD_PER_SECOND * targetSeconds;
      breakdown.push({
        item: `Claude script condenser (${variantCount} × $${CLAUDE_CONDENSER_USD.toFixed(2)})`,
        cost: round4(variantCount * CLAUDE_CONDENSER_USD),
      });
      breakdown.push({
        item:
          `Instant UGC (HeyGen standard, ${targetSeconds}s) ` +
          `(${variantCount} × $${perVideoUsd.toFixed(2)})`,
        cost: round4(variantCount * perVideoUsd),
      });
      break;
    }
    case 'polish28_clone_ugc': {
      // Polish-28.0.0 Commit 64: full per-provider cost breakdown for
      // the cloned-UGC BYOK pipeline. Per operator's Phase-1 approved
      // decision, we surface each vendor line so users see exactly
      // where their money goes across their own connected keys.
      //
      // Real Phase-1 verified rates (2026):
      //   Claude script condenser              $0.02/variant
      //   Gemini vision (source + frame)       $0.05/variant
      //   Nano Banana Pro character clone      $0.13/variant  (~2K tokens × $120/1M)
      //   ElevenLabs voice clone (creation)    $0.00           (FREE)
      //   ElevenLabs TTS (~30s @ ~500 chars)   $0.01/variant  (Creator tier)
      //   HeyGen Avatar IV 1080p               $2.00/30s      ($0.0667/sec × 30)
      //   Supabase storage + ffmpeg extract    $0.02/variant
      //   -----------------------------------
      //   Total per 30s BYOK video             ~$2.23
      //
      // Duplicated constants (rather than imported from
      // @mbb/ai-providers) because @mbb/shared cannot depend on that
      // package without cycling the dep graph — same pattern the
      // polish25/26 branches above follow.
      const P28_CLAUDE = 0.02;
      const P28_GEMINI_VISION = 0.05;
      const P28_NANO_BANANA_PRO = 0.13;
      const P28_ELEVENLABS_TTS = 0.01;
      const P28_HEYGEN_AVATAR_IV_PER_SEC = (0.5 / 60) * 8; // 0.0667 $/sec = $4/min = $2/30s
      // Polish-28.0.5 Commit 64.5: Replicate ffmpeg replaces local
      // ffmpeg (2 predictions per gen — audio extract + first-frame
      // extract). cog-ffmpeg on Replicate is ~$0.005-0.02 per call.
      const P28_REPLICATE_FFMPEG = 0.03;
      const P28_STORAGE_FFMPEG = 0.02;
      const targetSeconds28 = targetSecondsHint ?? 30;
      const perVideoHeygen = P28_HEYGEN_AVATAR_IV_PER_SEC * targetSeconds28;
      breakdown.push({
        item: `Claude script condense (${variantCount} × $${P28_CLAUDE.toFixed(2)})`,
        cost: round4(variantCount * P28_CLAUDE),
      });
      breakdown.push({
        item: `Gemini vision — source + frame (${variantCount} × $${P28_GEMINI_VISION.toFixed(2)})`,
        cost: round4(variantCount * P28_GEMINI_VISION),
      });
      breakdown.push({
        item: `Nano Banana Pro character clone (${variantCount} × $${P28_NANO_BANANA_PRO.toFixed(2)})`,
        cost: round4(variantCount * P28_NANO_BANANA_PRO),
      });
      breakdown.push({
        item: `ElevenLabs voice clone (creation, free)`,
        cost: 0,
      });
      breakdown.push({
        item: `ElevenLabs TTS with cloned voice (${variantCount} × $${P28_ELEVENLABS_TTS.toFixed(2)})`,
        cost: round4(variantCount * P28_ELEVENLABS_TTS),
      });
      breakdown.push({
        item:
          `HeyGen Avatar IV lip-sync 1080p (${targetSeconds28}s) ` +
          `(${variantCount} × $${perVideoHeygen.toFixed(2)})`,
        cost: round4(variantCount * perVideoHeygen),
      });
      breakdown.push({
        item: `Replicate ffmpeg — audio + frame extract (${variantCount} × $${P28_REPLICATE_FFMPEG.toFixed(2)})`,
        cost: round4(variantCount * P28_REPLICATE_FFMPEG),
      });
      breakdown.push({
        item: `Storage (${variantCount} × $${P28_STORAGE_FFMPEG.toFixed(2)})`,
        cost: round4(variantCount * P28_STORAGE_FFMPEG),
      });
      break;
    }
    case 'polish28_variations_ugc': {
      // Polish-28.3.0 Commit 85: variations pipeline. Same providers
      // as clone mode EXCEPT no Replicate (no source-frame extract —
      // characters are generated fresh from persona text). Claude
      // gets an extra batch call for persona+script generation (~$0.05).
      const V28_CLAUDE_BATCH = 0.05; // single batch call for all N personas+scripts
      const V28_NANO_BANANA_PRO = 0.13;
      const V28_HEYGEN_AVATAR_IV_PER_SEC = (0.5 / 60) * 8;
      const V28_STORAGE = 0.02;
      const targetSecondsV28 = targetSecondsHint ?? 30;
      const perVideoHeygenV28 = V28_HEYGEN_AVATAR_IV_PER_SEC * targetSecondsV28;
      breakdown.push({
        item: `Claude persona+script batch (1 call, produces ${variantCount} pairs)`,
        cost: round4(V28_CLAUDE_BATCH),
      });
      breakdown.push({
        item: `Nano Banana Pro character (${variantCount} × $${V28_NANO_BANANA_PRO.toFixed(2)})`,
        cost: round4(variantCount * V28_NANO_BANANA_PRO),
      });
      breakdown.push({
        item:
          `HeyGen Avatar IV lip-sync 1080p + native TTS (${targetSecondsV28}s) ` +
          `(${variantCount} × $${perVideoHeygenV28.toFixed(2)})`,
        cost: round4(variantCount * perVideoHeygenV28),
      });
      breakdown.push({
        item: `Storage (${variantCount} × $${V28_STORAGE.toFixed(2)})`,
        cost: round4(variantCount * V28_STORAGE),
      });
      break;
    }
    case 'polish29_seedance': {
      // Polish-29.0.6 Commit 115: credit-backed Seedance. The
      // estimate here is the CREDIT dollar cost (40 credits *
      // $0.02 = $0.80 per clip), NOT the useapi.net-side vendor
      // cost. The frontend renders this as "Costs 40 credits
      // ($0.80)" via CostPreviewBadge; the estimator surfaces it
      // as an ordinary dollar-cost line so the shared cost
      // rollup keeps working.
      const P29_CREDITS_PER_CLIP = 40;
      const P29_CREDIT_UNIT_USD = 0.02;
      const P29_PER_CLIP_USD = P29_CREDITS_PER_CLIP * P29_CREDIT_UNIT_USD;
      breakdown.push({
        item: `Seedance 2.5 via credits (${variantCount} × ${P29_CREDITS_PER_CLIP} credits @ $${P29_CREDIT_UNIT_USD.toFixed(2)})`,
        cost: round4(variantCount * P29_PER_CLIP_USD),
      });
      break;
    }
    case 'polish30_omni_variations': {
      // Polish-29.0.37 Commit 146: Google Flow / Omni chain.
      // Full 10s composite ≈ 47 Flow credits at Ultra ($0.47), so:
      //   Seed still (Nano Banana 2 Lite):  0 Flow credits
      //   Seed clip (Omni 4s, I2V):         7 Flow credits
      //   Each extend (Omni V2V):           20 Flow credits
      //   Concat:                           0 Flow credits
      // Model at ~3 clips per variation (10s composite). Frontend
      // shows this as the retail $ line; the credit-mode reservation
      // uses the omni-flash-ugc credit model in credit-pricing.ts.
      const target30 = targetSecondsHint ?? 30;
      const clipCount30 = Math.max(2, Math.min(10, Math.ceil(target30 / 4)));
      const OMNI_SEED_USD = 0.07;
      const OMNI_EXTEND_USD = 0.2;
      const OMNI_STORAGE = 0.02;
      const perVariantUsd = OMNI_SEED_USD + (clipCount30 - 1) * OMNI_EXTEND_USD + OMNI_STORAGE;
      breakdown.push({
        item: `Omni 1.1 Flash chain (1 seed + ${clipCount30 - 1} V2V extends @ 4s)`,
        cost: round4(variantCount * perVariantUsd),
      });
      break;
    }
    case 'polish29_seedance_variations': {
      // Polish-29.0.10 Commit 119: multi-clip Seedance variations.
      // Per-variant = M clips × per-clip credit dollar cost. Model
      // tier chosen at request time (Seedance 2.0 Fast / 2.0 / 2.5)
      // so we surface the mid-tier default (Seedance 2.0 = 20
      // credits) as the estimator baseline. Actual credit spend at
      // reserve time uses the runtime metadata.model_id from the
      // job row. Plus a Claude batch, N × Nano Banana Pro
      // characters, N × Replicate concat.
      const V29_CLAUDE_BATCH = 0.05;
      const V29_NANO_BANANA = 0.13;
      const V29_REPLICATE_CONCAT = 0.02;
      const V29_STORAGE = 0.02;
      // Duration → clip count. 8s per Seedance clip; 30s → 4 clips.
      const target29 = targetSecondsHint ?? 30;
      const clipCount = Math.max(2, Math.min(10, Math.round(target29 / 8)));
      const V29_CREDIT_UNIT_USD = 0.02;
      const V29_CREDITS_PER_CLIP_DEFAULT = 20; // Seedance 2.0 tier baseline
      const V29_PER_CLIP_USD = V29_CREDITS_PER_CLIP_DEFAULT * V29_CREDIT_UNIT_USD;
      breakdown.push({
        item: `Claude persona+script batch (1 call, produces ${variantCount} pairs)`,
        cost: round4(V29_CLAUDE_BATCH),
      });
      breakdown.push({
        item: `Nano Banana Pro character (${variantCount} × $${V29_NANO_BANANA.toFixed(2)})`,
        cost: round4(variantCount * V29_NANO_BANANA),
      });
      breakdown.push({
        item:
          `Seedance clips (${variantCount} variants × ${clipCount} clips × ` +
          `${V29_CREDITS_PER_CLIP_DEFAULT} credits @ $${V29_CREDIT_UNIT_USD.toFixed(2)})`,
        cost: round4(variantCount * clipCount * V29_PER_CLIP_USD),
      });
      breakdown.push({
        item: `Replicate ffmpeg-concat (${variantCount} × $${V29_REPLICATE_CONCAT.toFixed(2)})`,
        cost: round4(variantCount * V29_REPLICATE_CONCAT),
      });
      breakdown.push({
        item: `Storage (${variantCount} × $${V29_STORAGE.toFixed(2)})`,
        cost: round4(variantCount * V29_STORAGE),
      });
      break;
    }
    case 'polish32_vidlab_wan_4_preview': {
      // Polish-31.0.73: VidLab Wan 4 Preview. Platform-key pipeline —
      // user pays VidLab-side only ($0.09 start frame + $0.20 per 10s
      // chunk). ~$2.19 per 60s ad.
      const VIDLAB_PER_VARIANT_USD = 2.19;
      breakdown.push({
        item: `VidLab Wan 4 Preview (${variantCount} × $${VIDLAB_PER_VARIANT_USD.toFixed(2)})`,
        cost: round4(variantCount * VIDLAB_PER_VARIANT_USD),
      });
      break;
    }
    case 'polish31_heygen_video': {
      // Polish-30.0.0 Commit 172: HeyGen Video 1.0 convergence pipeline.
      // Per variant:
      //   Claude persona+script batch (one call for N pairs)   $0.05 / N
      //   Nano Banana Pro character still                     $0.13
      //   HeyGen Video 1.0 clips (M × 8s × $0.01/sec promo)
      //   Replicate ffmpeg-concat                             $0.02
      //   Storage                                             $0.02
      // 60s source → M=~7 clips → ~$0.56 clips → ~$0.76/variant.
      const V31_CLAUDE_BATCH = 0.05;
      const V31_NANO_BANANA = 0.13;
      const V31_REPLICATE_CONCAT = 0.02;
      const V31_STORAGE = 0.02;
      const V31_HEYGEN_PER_SEC = 0.01;
      const V31_CLIP_SECONDS = 8;
      const target31 = targetSecondsHint ?? 30;
      const clipCount31 = Math.max(2, Math.min(40, Math.round(target31 / V31_CLIP_SECONDS)));
      const perVariantClipsUsd = clipCount31 * V31_CLIP_SECONDS * V31_HEYGEN_PER_SEC;
      breakdown.push({
        item: `Claude persona+script batch (1 call, produces ${variantCount} pairs)`,
        cost: round4(V31_CLAUDE_BATCH),
      });
      breakdown.push({
        item: `Nano Banana Pro character (${variantCount} × $${V31_NANO_BANANA.toFixed(2)})`,
        cost: round4(variantCount * V31_NANO_BANANA),
      });
      breakdown.push({
        item:
          `HeyGen Video 1.0 clips (${variantCount} variants × ${clipCount31} clips × ` +
          `${V31_CLIP_SECONDS}s × $${V31_HEYGEN_PER_SEC.toFixed(2)}/sec, promo)`,
        cost: round4(variantCount * perVariantClipsUsd),
      });
      breakdown.push({
        item: `Replicate ffmpeg-concat (${variantCount} × $${V31_REPLICATE_CONCAT.toFixed(2)})`,
        cost: round4(variantCount * V31_REPLICATE_CONCAT),
      });
      breakdown.push({
        item: `Storage (${variantCount} × $${V31_STORAGE.toFixed(2)})`,
        cost: round4(variantCount * V31_STORAGE),
      });
      break;
    }
  }
  const estimateUsd = round4(breakdown.reduce((sum, b) => sum + b.cost, 0));
  return { estimateUsd, breakdown };
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

// =========================================================================
// Polish-20: descriptor-driven video-model cost estimator
// =========================================================================
//
// Cost per variant:
//   $0.05 Claude script (one call returns the segments[] array for the
//   whole variant) + total_output_seconds × usdPerSecond
//   + $0.15 Replicate ffmpeg-concat when segmentCount > 1.
//
// Segment count comes from computeSegmentCountForModel(model, target).
// Total billed seconds = segmentCount × model.maxSingleCallSeconds
// (each per-call submit runs at the model's per-call cap; last chunk
// is billed at the cap even if the user's target is slightly less).

const VIDEO_MODEL_CLAUDE_SCRIPT_USD = 0.05;
const VIDEO_MODEL_STITCH_USD = 0.15;
const VIDEO_MODEL_DEFAULT_TARGET_SECONDS = 30;
/**
 * Polish-21.0.8 hotfix: per-variant character reference image cost.
 *
 * Migrated from Nano Banana Pro (~$0.15/img) to Nano Banana 2
 * (~$0.08/img) after operator diagnosed the Pro API was silently
 * smart-downgrading UGC character faces (widespread April 2026
 * complaint pattern). Same Linda prompt, better model, half the
 * price + ~3× faster.
 *
 * Only billed on the Hedra Character 3 branch — that's the only
 * flow that generates a per-variant Nano Banana reference image.
 * Legacy kie.ai models produce text-to-video without a reference
 * image and don't hit this cost.
 */
export const VIDEO_MODEL_NANO_BANANA_PER_VARIANT_USD = 0.08;

interface EstimateByVideoModelInput {
  modelId: VideoModelId;
  providerId: VideoProviderId | undefined;
  variantCount: number;
  targetSeconds?: number;
}

function estimateByVideoModel(input: EstimateByVideoModelInput): CostEstimate {
  const { modelId, variantCount } = input;
  const breakdown: CostBreakdownItem[] = [];
  const target = input.targetSeconds ?? VIDEO_MODEL_DEFAULT_TARGET_SECONDS;
  const model = getVideoModel(modelId);
  const config = input.providerId ? getModelProviderConfig(modelId, input.providerId) : undefined;

  // Defensive guard: unknown model or no live provider yields a zero
  // estimate so the form's cost display renders "$0.00" instead of
  // crashing. The estimator IS the source of truth for the daily-cap
  // check, so an unknown model can't accidentally allow spend either
  // — the worker refuses to run without a valid config.
  if (!model || !config) {
    return { estimateUsd: 0, breakdown: [] };
  }

  // Polish-21: Hedra models bill by ACTUAL audio duration, not by
  // the per-call cap. maxSingleCallSeconds is a hard limit, not a
  // billing unit for Hedra. The rest of the descriptor (seedance /
  // kling on kie.ai) charges the full per-call cap even when the
  // target is shorter, so we branch on the provider here rather
  // than adding a billsByActualDuration flag to VideoModel.
  //
  // Polish-21.0.9: broadened from modelId === 'hedra_character_3'
  // to providerId === 'hedra' so both Kling Avatar v2 variants
  // (Standard + Pro) get the same actual-duration billing +
  // Nano Banana 2 reference-image cost line as Character 3.
  const billsByActualDuration = config.providerId === 'hedra';

  const segmentCount = computeSegmentCountForModel(model, target);
  const billedSecondsPerVariant = billsByActualDuration
    ? Math.max(1, Math.round(target))
    : segmentCount * model.maxSingleCallSeconds;
  const totalSegments = variantCount * segmentCount;

  breakdown.push({
    item: `Claude segments script (${variantCount} × $${VIDEO_MODEL_CLAUDE_SCRIPT_USD.toFixed(2)})`,
    cost: round4(variantCount * VIDEO_MODEL_CLAUDE_SCRIPT_USD),
  });
  if (billsByActualDuration) {
    // Polish-21: Hedra ships one video per variant with cost driven
    // by audio length. Present as "variants × seconds" rather than
    // "segments × per-call cap".
    breakdown.push({
      item:
        `${model.displayName} (${variantCount} × ${billedSecondsPerVariant}s × ` +
        `~$${config.usdPerSecond.toFixed(3)}/sec)`,
      cost: round4(variantCount * billedSecondsPerVariant * config.usdPerSecond),
    });
    // Polish-21.0.8: Nano Banana 2 per-variant character reference
    // image. Was omitted from earlier Hedra estimates; adding here
    // so the operator's cost preview reflects the actual bot spend.
    breakdown.push({
      item: `Nano Banana 2 reference image (${variantCount} × $${VIDEO_MODEL_NANO_BANANA_PER_VARIANT_USD.toFixed(2)})`,
      cost: round4(variantCount * VIDEO_MODEL_NANO_BANANA_PER_VARIANT_USD),
    });
  } else {
    breakdown.push({
      item:
        `${model.displayName} (${totalSegments} segment${totalSegments === 1 ? '' : 's'} × ` +
        `${model.maxSingleCallSeconds}s × $${config.usdPerSecond.toFixed(3)}/sec)`,
      cost: round4(variantCount * billedSecondsPerVariant * config.usdPerSecond),
    });
    if (segmentCount > 1) {
      breakdown.push({
        item: `Replicate ffmpeg-concat (${variantCount} × $${VIDEO_MODEL_STITCH_USD.toFixed(2)})`,
        cost: round4(variantCount * VIDEO_MODEL_STITCH_USD),
      });
    }
  }

  const estimateUsd = round4(breakdown.reduce((sum, b) => sum + b.cost, 0));
  return { estimateUsd, breakdown };
}

// Silences the linter for the config list — kept live so tests can
// assert the MODEL_PROVIDER_CONFIGS coverage matrix stays populated.
void MODEL_PROVIDER_CONFIGS;
void VIDEO_MODELS;
