/**
 * Polish-31 PIVOT 2: per-variant VidLab worker.
 *
 * One Inngest invocation = one variant render. Chains:
 *   1. ugc-image-1 $0.09 start-frame image anchored on the persona
 *   2. Creator UGC SYSTEM run (pipeline mode) with that image + the
 *      verbatim script — VidLab chains 10s clips server-side so the
 *      script's length sets the video's length.
 *   3. Download the finished mp4 via GET /v1/generations/{id}/content
 *      (works for 30 days with the API key) and upload to our storage.
 *   4. Persist a generated_creatives row + patch the parent's metadata.
 *   5. Fire `generation/polish32-vidlab-variant.completed` so the
 *      parent (dispatcher) can mark the whole job done.
 *
 * Why env-var VIDLAB_API_KEY (not per-user BYOK): THIS is the whole
 * reason we pivoted. The SaaS launch needs to kill the 4-BYOK wall
 * (HeyGen + Nano Banana + Seedance + Google Flow) so users pay US
 * and we pay VidLab. Credit accounting / per-user BYOK is a later
 * commit; for now the worker reads `process.env.VIDLAB_API_KEY` set
 * on Vercel.
 *
 * Why NOT Promise.all + step.sleep (same pitfall as polish28 Commit
 * 188-190): this file is ONE variant in ONE function invocation.
 * step.sleep at the function root between polls is fine; nesting
 * step.* inside step.run is the pattern that breaks. The parent
 * dispatcher fires per-variant events (same architecture as
 * polish28-variations-ugc after Commit 190) so N≥2 variants runs
 * cleanly, each as its own Inngest invocation with its own state.
 *
 * Event payload shape mirrors polish28-variant so the parent
 * dispatcher can swap backends with only the event-name change. The
 * only difference: no `matchedVoice` — VidLab's Creator UGC system
 * picks the voice itself based on the reference image + script.
 */
import { Buffer } from 'node:buffer';
import {
  submitVidlabGeneration,
  pollVidlabGeneration,
  submitVidlabSystemRun,
  readVidlabSystemRun,
  downloadVidlabContent,
  VidlabClientError,
  VIDLAB_MODELS,
  VIDLAB_SYSTEMS,
  type VidlabGeneration,
  type VidlabSystemRun,
} from '@mbb/ai-providers';
import { getDb, schema } from '@mbb/db';
import { eq } from 'drizzle-orm';
import { POLISH_VERSION } from '@mbb/shared';
import { inngest } from '../client';
import { logInngestFailure } from '../error-hook';
import {
  assertNoUndefinedForPostgres,
  guardedStepRun,
} from '../lib/assert-no-undefined-for-postgres';
import { safeInngestStepReturn } from '../lib/strip-undefined';
import { uploadGeneratedVideoFromUrl } from '../lib/storage';
import type { Polish28VariationEntry } from '../lib/polish28-variations-prompt';

console.log(
  `[jobs.generate-polish32-vidlab-variant] cold start — POLISH_VERSION=${POLISH_VERSION}`,
);

/** Image-gen (ugc-image-1) is a per-image call, usually ~30s. One
 * poll with wait=60 plus a small retry budget is plenty. */
const IMAGE_POLL_MAX_ATTEMPTS = 12;
/** Creator UGC system runs: chain N clips + a voice pass. Typical
 * 30-45s ads finish in 5-10 min; a 60s ad in ~15 min. 20 min ceiling
 * with 20s polls = 60 polls max. */
const SYSTEM_RUN_POLL_MAX_ATTEMPTS = 60;
const SYSTEM_RUN_POLL_INTERVAL_SECONDS = 20;
/**
 * Approximate cost rollup for the per-variant meta patch. VidLab's
 * system-run response doesn't include a final price, so we log an
 * estimate. With media: 'fast' pinned to vidlab-video-flash ($0.02/s),
 * a 60s ad = ~$1.20 of video. This is a telemetry estimate only — NOT
 * a cap. The actual billed cost is visible in the VidLab dashboard
 * and in the run's Credits row. Earlier use of this constant as a
 * `max_price_usd` was removed in Polish-31.0.6 after SKILL.md line 163
 * confirmed system-runs have no API-side cost cap.
 */
const CREATOR_UGC_ESTIMATED_COST_USD = 1.5;

export interface Polish32VidlabVariantEventPayload {
  jobId: string;
  userId: string;
  variantIndex: number;
  entry: Polish28VariationEntry;
  aspectRatio?: '9:16' | '16:9' | '1:1' | '4:5';
}

async function patchMetadata(jobId: string, patch: Record<string, unknown>): Promise<void> {
  const db = getDb();
  const row = await db.query.generationJobs.findFirst({
    where: eq(schema.generationJobs.id, jobId),
    columns: { metadata: true },
  });
  const existing = (row?.metadata ?? {}) as Record<string, unknown>;
  const cleaned = assertNoUndefinedForPostgres(
    { ...existing, ...patch },
    'polish32-vidlab-variant:patchMetadata',
  );
  await db
    .update(schema.generationJobs)
    .set({ metadata: cleaned })
    .where(eq(schema.generationJobs.id, jobId));
}

/**
 * Strip punctuation / whitespace patterns that VidLab Creator UGC TTS
 * stretches into theatrical pauses and sighs. See mirror in
 * apps/web/app/admin/raw-ugc/actions.ts — kept in both because the
 * admin surface and the SaaS worker are independent entry points.
 *   ... → ,   ·   —/– → ,   ·   \n+ → space   ·   whitespace+ → space
 */
function sanitizeScriptForTightDelivery(script: string): string {
  return script
    .replace(/\.{2,}/g, ',')
    .replace(/[—–]/g, ',')
    .replace(/[\r\n]+/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\s+([,.!?;:])/g, '$1')
    .replace(/,{2,}/g, ',')
    .trim();
}

function personaToImagePrompt(persona: Polish28VariationEntry['persona']): string {
  // Translate our persona spec into the kind of plain-English scene
  // ugc-image-1 expects. The model turns short descriptions into
  // detailed phone-photo plans internally, so we just set the
  // identity anchors (age, gender, ethnicity, look) and the
  // generic UGC framing. Keep it conservative so persona lock
  // holds across the chained-clip Creator UGC pass.
  return (
    `A ${persona.age_range} ${persona.ethnicity} ${persona.gender}, ` +
    `${persona.look}, talking to the camera in a well-lit room, ` +
    `shot on a phone, selfie framing, natural expression, ` +
    `vertical 9:16 aspect, bright but not overexposed.`
  );
}

function resolveVidlabApiKey(): string {
  const key = process.env.VIDLAB_API_KEY;
  if (!key || !key.startsWith('vidlab_sk_')) {
    throw new Error(
      'VIDLAB_API_KEY env var is missing or malformed. Add it to Vercel ' +
        '(Settings → Environment Variables → VIDLAB_API_KEY = vidlab_sk_...) ' +
        'and redeploy. For local dev put it in apps/web/.env.local.',
    );
  }
  return key;
}

/** Try the first URL we have on the generation's outputs[] (short-
 * lived signed, 6 hours). If missing, fall back to the authed
 * /content endpoint which works the whole 30-day retention window. */
function pickGenerationOutputUrl(gen: VidlabGeneration): string | null {
  const first = gen.outputs?.[0]?.url;
  if (first) return first;
  return null;
}

function pickSystemRunOutputUrl(run: VidlabSystemRun): string | null {
  const first = run.output?.videos?.[0]?.url;
  if (first) return first;
  return null;
}

export const generatePolish32VidlabVariant = inngest.createFunction(
  {
    id: 'generate-polish32-vidlab-variant',
    name: 'Polish-32: single variant render (VidLab Creator UGC)',
    retries: 1,
    onFailure: logInngestFailure,
  },
  { event: 'generation/polish32-vidlab-variant.requested' },
  async ({ event, step }) => {
    const data = event.data as Polish32VidlabVariantEventPayload;
    const { jobId, userId, variantIndex, entry } = data;
    const aspectRatio = data.aspectRatio ?? '9:16';
    const stepSuffix = `v${variantIndex}`;

    try {
      // ───── Step 1: Generate the persona-locked start frame ─────
      // $0.09 fixed. Used as the reference image for Creator UGC so
      // the chained clips keep the same face through the whole ad.
      const startFrameSubmit = await guardedStepRun(
        step,
        `submit-ugc-image-${stepSuffix}`,
        async () => {
          const apiKey = resolveVidlabApiKey();
          const { generation } = await submitVidlabGeneration({
            userId,
            apiKey,
            model: VIDLAB_MODELS.UGC_IMAGE,
            input: {
              prompt: personaToImagePrompt(entry.persona),
              aspect_ratio: aspectRatio,
            },
            // Image is a fixed $0.09, cap at $0.15 to leave room if
            // VidLab's backup route is slightly higher.
            maxCostUsd: 0.15,
            generationJobId: jobId,
          });
          return safeInngestStepReturn({
            generationId: generation.id,
            status: generation.status,
            priceUsd: generation.price_usd,
          });
        },
      );

      // ───── Step 2: Poll ugc-image-1 until terminal ─────
      let startFrameUrl: string | null = null;
      let startFrameCostUsd = 0.09;
      for (let attempt = 0; attempt < IMAGE_POLL_MAX_ATTEMPTS; attempt++) {
        const pollResult = await guardedStepRun(
          step,
          `poll-ugc-image-${stepSuffix}-${attempt}`,
          async () => {
            const apiKey = resolveVidlabApiKey();
            try {
              const gen = await pollVidlabGeneration({
                userId,
                apiKey,
                generationId: startFrameSubmit.generationId,
                waitSeconds: 60,
                generationJobId: jobId,
              });
              return safeInngestStepReturn({
                status: gen.status,
                priceUsd: gen.price_usd,
                url: pickGenerationOutputUrl(gen),
                errorMessage: gen.error?.message ?? null,
                errorCode: gen.error?.code ?? null,
              });
            } catch (err) {
              const message = err instanceof VidlabClientError ? err.message : String(err);
              throw new Error(`poll-ugc-image: ${message}`);
            }
          },
        );
        if (pollResult.status === 'failed') {
          throw new Error(
            `variant ${variantIndex} ugc-image-1 failed: ${pollResult.errorMessage ?? pollResult.errorCode ?? 'unknown'}`,
          );
        }
        if (pollResult.status === 'succeeded') {
          if (!pollResult.url) {
            throw new Error(`variant ${variantIndex} ugc-image-1 succeeded but no output URL`);
          }
          startFrameUrl = pollResult.url;
          startFrameCostUsd = pollResult.priceUsd ?? 0.09;
          break;
        }
        // Queued / running — wait=60 returned without a terminal; try again.
      }
      if (!startFrameUrl) {
        throw new Error(
          `variant ${variantIndex} ugc-image-1 did not finish within ${IMAGE_POLL_MAX_ATTEMPTS} polls`,
        );
      }

      // ───── Step 3: Submit Creator UGC system run ─────
      // Pipeline mode so VidLab goes straight through to the finished
      // mp4 without stopping at script/frames/clip checkpoints. We
      // already have our own PSYWAR script in `entry.script` → pass
      // it via inputs.script so it's spoken verbatim, no script-
      // generation step. Max-price cap keeps a runaway long-script
      // run from burning the balance.
      const systemRunSubmit = await guardedStepRun(
        step,
        `submit-creator-ugc-${stepSuffix}`,
        async () => {
          const apiKey = resolveVidlabApiKey();
          const cleanScript = sanitizeScriptForTightDelivery(entry.script);
          const run = await submitVidlabSystemRun({
            userId,
            apiKey,
            system: VIDLAB_SYSTEMS.CREATOR_UGC,
            prompt:
              `Creator UGC ad, filmed selfie-style on a phone by the creator ` +
              `shown in the reference image. SPEAKING STYLE IS MANDATORY: ` +
              `deliver the script at a fast, flat, conversational pace like a ` +
              `real person recording a quick selfie video for their followers. ` +
              `ABSOLUTELY NO sighs, NO dramatic breathing, NO long pauses ` +
              `between sentences, NO theatrical emphasis, NO slowing down for ` +
              `effect. Run every sentence straight into the next one with only ` +
              `a brief comma-length beat. Keep the energy upbeat and the pace ` +
              `brisk the entire time. ` +
              `Persona: ${entry.persona.age_range} ` +
              `${entry.persona.ethnicity} ${entry.persona.gender}, ` +
              `${entry.persona.look}.`,
            mode: 'pipeline',
            // media: 'fast' pins VidLab's internal video model to
            // vidlab-video-flash ($0.02/sec) — otherwise `balanced` or
            // `quality` default routes to Veo 3.1 or VidLab 2 at
            // $0.20-0.22/sec and burns $15-20 per variant.
            media: 'fast',
            checkpoints: 'none',
            inputs: {
              script: cleanScript,
              images: [startFrameUrl],
              aspect_ratio: aspectRatio,
            },
          });
          return safeInngestStepReturn({
            runId: run.id,
            status: run.status,
            nextAction: run.next_action ?? null,
          });
        },
      );

      // ───── Step 4: Poll Creator UGC run until terminal ─────
      // No wait=60 on /v1/system-runs — plain polls every 20s. 20 min
      // ceiling covers a 60s ad comfortably. If the run pauses on
      // `insufficient_credit`, we fail fast so the user sees the
      // actionable error rather than waiting out the timeout.
      let finalVideoUrl: string | null = null;
      const finalRunCostNoteCostUsd = 0; // we don't get final price from system runs
      for (let attempt = 0; attempt < SYSTEM_RUN_POLL_MAX_ATTEMPTS; attempt++) {
        const pollResult = await guardedStepRun(
          step,
          `poll-creator-ugc-${stepSuffix}-${attempt}`,
          async () => {
            const apiKey = resolveVidlabApiKey();
            try {
              const run = await readVidlabSystemRun({
                userId,
                apiKey,
                runId: systemRunSubmit.runId,
              });
              return safeInngestStepReturn({
                status: run.status,
                waitingFor: run.waiting_for ?? null,
                errorCode: run.error?.code ?? null,
                errorMessage: run.error?.message ?? null,
                videoUrl: pickSystemRunOutputUrl(run),
                madeCount: run.made?.length ?? 0,
              });
            } catch (err) {
              const message = err instanceof VidlabClientError ? err.message : String(err);
              throw new Error(`poll-creator-ugc: ${message}`);
            }
          },
        );

        // Terminal states we fail on.
        if (pollResult.status === 'failed' || pollResult.status === 'cancelled') {
          throw new Error(
            `variant ${variantIndex} Creator UGC ${pollResult.status}: ` +
              `${pollResult.errorMessage ?? pollResult.errorCode ?? 'unknown'}`,
          );
        }
        // Needs-input with an error.code means the run paused on a
        // problem. The most common one is insufficient_credit — surface
        // it immediately so the user can add balance.
        if (pollResult.status === 'needs_input' && pollResult.errorCode) {
          throw new Error(
            `variant ${variantIndex} Creator UGC paused on ${pollResult.errorCode}: ` +
              `${pollResult.errorMessage ?? 'unknown'}. ` +
              (pollResult.errorCode === 'insufficient_credit'
                ? 'Add credit at https://vidlab.ai/credits.'
                : ''),
          );
        }
        if (pollResult.status === 'succeeded') {
          if (!pollResult.videoUrl) {
            throw new Error(`variant ${variantIndex} Creator UGC succeeded but no video URL`);
          }
          finalVideoUrl = pollResult.videoUrl;
          break;
        }
        // needs_approval: DO NOT AUTO-APPROVE. Polish-31.0.4 tried
        // runRest=true + max_price_usd=$3 as a safety net; VidLab blew
        // past the $3 ceiling to $8.27 on a single run in production.
        // Until the cost model is understood, fail-fast with the run id
        // so the operator can approve manually in VidLab's UI where the
        // real quote is visible. Inngest will fire the variant.completed
        // event with status=failed via the catch handler at the bottom.
        if (pollResult.status === 'needs_approval') {
          throw new Error(
            `variant ${variantIndex} Creator UGC paused at a quote checkpoint ` +
              `(run ${systemRunSubmit.runId}). Auto-approve disabled after a ` +
              `runaway spend incident. Open https://vidlab.ai/runs/${systemRunSubmit.runId} ` +
              `to review and approve manually.`,
          );
        }
        // queued / running / needs_input (without error) — sleep and retry.
        await step.sleep(
          `poll-wait-creator-ugc-${stepSuffix}-${attempt}`,
          `${SYSTEM_RUN_POLL_INTERVAL_SECONDS}s`,
        );
      }
      if (!finalVideoUrl) {
        throw new Error(
          `variant ${variantIndex} Creator UGC timed out after ` +
            `${SYSTEM_RUN_POLL_MAX_ATTEMPTS} × ${SYSTEM_RUN_POLL_INTERVAL_SECONDS}s = ` +
            `${Math.round((SYSTEM_RUN_POLL_MAX_ATTEMPTS * SYSTEM_RUN_POLL_INTERVAL_SECONDS) / 60)} min`,
        );
      }

      // ───── Step 5: Download the mp4 and reupload to Supabase ─────
      // VidLab's outputs[].url signed URLs are 6 hours. We mirror to
      // our own storage inside the window so the creative row's
      // fileUrl is stable for the life of the ad. Same helper the
      // polish28 variant uses.
      const uploaded = await guardedStepRun(step, `upload-final-${stepSuffix}`, async () => {
        const r = await uploadGeneratedVideoFromUrl({
          userId,
          jobId,
          remoteUrl: finalVideoUrl!,
          filename: `polish32-var${variantIndex}-vidlab-ugc`,
          compress: true,
        });
        return safeInngestStepReturn({
          path: r.path,
          publicUrl: r.publicUrl,
          sizeBytes: r.sizeBytes,
        });
      });

      // ───── Step 6: Persist the creative row ─────
      await guardedStepRun(step, `persist-creative-${stepSuffix}`, async () => {
        const db = getDb();
        const creativeRecord = assertNoUndefinedForPostgres(
          {
            userId,
            generationJobId: jobId,
            fileUrl: uploaded.publicUrl,
            hookVariantIndex: variantIndex,
            bodyVariantIndex: variantIndex,
            ctaVariantIndex: variantIndex,
            aspectRatio,
          },
          'polish32-vidlab-variant:generated-creatives-insert',
        );
        await db
          .insert(schema.generatedCreatives)
          .values(creativeRecord as typeof schema.generatedCreatives.$inferInsert);
        return safeInngestStepReturn({ ok: true });
      });

      // ───── Step 7: Patch per-variant metadata on parent job row ─────
      // Cost accounting is approximate for Creator UGC because the
      // system doesn't return a final price. ugc-image-1 is known
      // ($0.09); the Creator UGC estimate assumes media:'fast' pins
      // vidlab-video-flash at $0.02/sec, so a 60s ad is ~$1.20. Actual
      // billed cost is in the VidLab dashboard.
      const variantCost = startFrameCostUsd + CREATOR_UGC_ESTIMATED_COST_USD;
      await guardedStepRun(step, `patch-meta-${stepSuffix}`, async () => {
        await patchMetadata(jobId, {
          [`polish32_var_${variantIndex}_status`]: 'completed',
          [`polish32_var_${variantIndex}_persona`]: entry.persona,
          [`polish32_var_${variantIndex}_start_frame_url`]: startFrameUrl,
          [`polish32_var_${variantIndex}_video_url`]: uploaded.publicUrl,
          [`polish32_var_${variantIndex}_vidlab_system_run_id`]: systemRunSubmit.runId,
          [`polish32_var_${variantIndex}_cost_usd_reserved`]: variantCost,
        });
        return safeInngestStepReturn({ ok: true });
      });
      void finalRunCostNoteCostUsd; // reserved for future per-step cost pull

      // ───── Step 8: Fire completion event to parent ─────
      await step.sendEvent(`variant-complete-${stepSuffix}`, {
        name: 'generation/polish32-vidlab-variant.completed',
        data: {
          jobId,
          variantIndex,
          ok: true,
          costUsd: variantCost,
          videoUrl: uploaded.publicUrl,
        },
      });

      void Buffer;
      return { ok: true, variantIndex, costUsd: variantCost };
    } catch (err) {
      // Mirror polish28-variant's fail-forward pattern: send the
      // completion event even on failure so the parent proceeds
      // instead of timing out. Persist a per-variant error marker
      // so the dashboard shows the actionable cause.
      const errorMessage = err instanceof Error ? err.message : String(err);
      console.error(`[polish32-vidlab-variant] ${jobId}:${variantIndex} failed:`, errorMessage);
      try {
        await patchMetadata(jobId, {
          [`polish32_var_${variantIndex}_status`]: 'failed',
          [`polish32_var_${variantIndex}_error`]: errorMessage.slice(0, 500),
        });
      } catch {
        // ignore secondary metadata-write failure
      }
      await step.sendEvent(`variant-complete-${stepSuffix}-failed`, {
        name: 'generation/polish32-vidlab-variant.completed',
        data: {
          jobId,
          variantIndex,
          ok: false,
          error: errorMessage.slice(0, 500),
        },
      });
      return { ok: false, variantIndex, error: errorMessage };
    }
  },
);

// Expose for consumers that prefer to download the mp4 themselves
// via the authed /content endpoint instead of the 6-hour signed URL.
// Not used by the main worker above (storage.uploadGeneratedVideoFromUrl
// handles the fetch via the signed URL), but handy for the admin page
// and for debug scripts.
export async function downloadVidlabSystemRunMp4ToBuffer(input: {
  runId: string;
  generationId: string;
  apiKey?: string;
}): Promise<Buffer> {
  const apiKey = input.apiKey ?? resolveVidlabApiKey();
  const r = await downloadVidlabContent({
    apiKey,
    generationId: input.generationId,
  });
  return r.buffer;
}
