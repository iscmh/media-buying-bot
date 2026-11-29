'use server';

import {
  pollVidlabGeneration,
  readVidlabSystemRun,
  submitVidlabGeneration,
  submitVidlabSystemRun,
  VidlabClientError,
  VIDLAB_MODELS,
  VIDLAB_SYSTEMS,
  type VidlabGeneration,
} from '@mbb/ai-providers';
import { requireAdmin } from '@/lib/admin-gate';

/**
 * Polish-31 PIVOT 3: admin-only raw UGC generator rewired onto VidLab.
 *
 * Replaces the Commit-187 Avatar IV + Nano Banana + HeyGen-voice-match
 * flow (3 BYOK keys) with VidLab's Creator UGC system (1 shared env
 * var). Admin picks persona + writes a script → server runs:
 *
 *   1. `ugc-image-1` generation to make the persona-locked start frame
 *      from the look + age + gender + ethnicity description. Polled
 *      inline here because image-gen typically finishes in 10-30s and
 *      we want the Creator UGC submit to go in the same request.
 *   2. `POST /v1/system-runs` with system=creator-ugc, pipeline mode,
 *      the verbatim script, the start-frame image, max_price_usd=$3.
 *      VidLab chains 10s clips internally — the script length sets
 *      the video length, no upstream cap.
 *   3. Returns the system run id (surfaced as `videoId` to keep the
 *      existing client component shape untouched). Client polls
 *      checkRawUgcStatusAction every ~5s; it maps the system run
 *      statuses back to the three buckets the UI expects:
 *      processing | completed | failed.
 *
 * Why env-var key (not per-admin BYOK): this page is admin-only, used
 * to pump ads off the shared SaaS account. The whole pivot is to kill
 * the BYOK wall.
 */

const START_FRAME_POLL_MAX_ATTEMPTS = 10;
const START_FRAME_POLL_WAIT_SECONDS = 20;
const CREATOR_UGC_MAX_PRICE_USD = 3.0;

function resolveVidlabApiKey(): string {
  const key = process.env.VIDLAB_API_KEY;
  if (!key || !key.startsWith('vidlab_sk_')) {
    throw new Error(
      'VIDLAB_API_KEY env var is missing or malformed. Add it to Vercel ' +
        '(Settings → Environment Variables → VIDLAB_API_KEY = vidlab_sk_...) ' +
        'and redeploy.',
    );
  }
  return key;
}

function personaToImagePrompt(input: {
  gender: string;
  ageRange: string;
  ethnicity: string;
  look: string;
}): string {
  return (
    `A ${input.ageRange} ${input.ethnicity} ${input.gender}, ` +
    `${input.look.trim()}, talking to the camera in a well-lit room, ` +
    `shot on a phone, selfie framing, natural expression, ` +
    `vertical 9:16 aspect, bright but not overexposed.`
  );
}

function pickGenerationOutputUrl(gen: VidlabGeneration): string | null {
  return gen.outputs?.[0]?.url ?? null;
}

export interface SubmitRawUgcInput {
  gender: 'male' | 'female';
  ageRange: string;
  ethnicity: string;
  look: string;
  script: string;
  /** Kept for backwards compat with the form; not used by VidLab. */
  videoName?: string;
}

export interface SubmitRawUgcResult {
  ok: boolean;
  /** System run id. Named videoId so the client component's state
   * shape doesn't change. Opaque to the client. */
  videoId?: string;
  /** Start-frame image URL (handy for the admin to eyeball). */
  characterUrl?: string;
  /** Static "VidLab auto" label so the existing UI copy keeps reading. */
  voiceName?: string;
  errorMessage?: string;
}

/**
 * Submit the full ugc-image-1 → Creator UGC chain. Server-side blocks
 * on the ~10-30s image gen so Creator UGC runs with a ready reference;
 * client then polls checkRawUgcStatusAction for the long-running
 * (minutes) Creator UGC pass.
 */
export async function submitRawUgcAction(input: SubmitRawUgcInput): Promise<SubmitRawUgcResult> {
  await requireAdmin();

  if (!input.gender || !input.ageRange || !input.ethnicity) {
    return { ok: false, errorMessage: 'Fill gender, age, and ethnicity.' };
  }
  if (!input.look?.trim()) return { ok: false, errorMessage: 'Describe the look.' };
  if (!input.script?.trim()) return { ok: false, errorMessage: 'Script is empty.' };

  let apiKey: string;
  try {
    apiKey = resolveVidlabApiKey();
  } catch (err) {
    return { ok: false, errorMessage: err instanceof Error ? err.message : String(err) };
  }

  // Need a stable userId for the chokepoint audit log + VidLab error
  // classification. requireAdmin's userId is the right one, but we
  // already consumed the admin check above; re-call it cheaply.
  const { userId } = await requireAdmin();

  // ───── Step 1: ugc-image-1 start frame ─────
  let startFrameUrl: string;
  try {
    const { generation } = await submitVidlabGeneration({
      userId,
      apiKey,
      model: VIDLAB_MODELS.UGC_IMAGE,
      input: {
        prompt: personaToImagePrompt(input),
        aspect_ratio: '9:16',
      },
      maxCostUsd: 0.15,
    });

    let resolvedUrl: string | null = null;
    for (let attempt = 0; attempt < START_FRAME_POLL_MAX_ATTEMPTS; attempt++) {
      const gen = await pollVidlabGeneration({
        userId,
        apiKey,
        generationId: generation.id,
        waitSeconds: START_FRAME_POLL_WAIT_SECONDS,
      });
      if (gen.status === 'failed') {
        return {
          ok: false,
          errorMessage: `Start-frame generation failed: ${gen.error?.message ?? gen.error?.code ?? 'unknown'}`,
        };
      }
      if (gen.status === 'succeeded') {
        resolvedUrl = pickGenerationOutputUrl(gen);
        if (!resolvedUrl) {
          return { ok: false, errorMessage: 'Start-frame succeeded but no output URL returned.' };
        }
        break;
      }
    }
    if (!resolvedUrl) {
      return {
        ok: false,
        errorMessage: `Start-frame did not finish after ${START_FRAME_POLL_MAX_ATTEMPTS} polls — try again.`,
      };
    }
    startFrameUrl = resolvedUrl;
  } catch (err) {
    if (err instanceof VidlabClientError) {
      return { ok: false, errorMessage: `Start-frame error (${err.kind}): ${err.message}` };
    }
    return {
      ok: false,
      errorMessage: `Start-frame crashed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  // ───── Step 2: Creator UGC system run, pipeline mode ─────
  try {
    const promptLine =
      `Creator UGC ad. Spoken verbatim by the creator shown in the reference image. ` +
      `Persona: ${input.ageRange} ${input.ethnicity} ${input.gender}, ${input.look.trim()}.`;
    const run = await submitVidlabSystemRun({
      userId,
      apiKey,
      system: VIDLAB_SYSTEMS.CREATOR_UGC,
      prompt: promptLine,
      mode: 'pipeline',
      maxPriceUsd: CREATOR_UGC_MAX_PRICE_USD,
      inputs: {
        script: input.script.trim(),
        images: [startFrameUrl],
        aspect_ratio: '9:16',
      },
    });
    return {
      ok: true,
      videoId: run.id,
      characterUrl: startFrameUrl,
      voiceName: 'VidLab auto',
    };
  } catch (err) {
    if (err instanceof VidlabClientError) {
      return {
        ok: false,
        errorMessage: `Creator UGC submit error (${err.kind}): ${err.message}`,
      };
    }
    return {
      ok: false,
      errorMessage: `Creator UGC submit crashed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export interface CheckRawUgcResult {
  ok: boolean;
  status: 'processing' | 'completed' | 'failed';
  videoUrl?: string;
  errorMessage?: string;
}

/**
 * Poll the Creator UGC run. Returns the same 3-bucket shape the old
 * HeyGen version did so the client component stays byte-for-byte
 * identical on the consumer side.
 */
export async function checkRawUgcStatusAction(runId: string): Promise<CheckRawUgcResult> {
  await requireAdmin();
  if (!runId) return { ok: false, status: 'failed', errorMessage: 'Missing run id.' };

  let apiKey: string;
  try {
    apiKey = resolveVidlabApiKey();
  } catch (err) {
    return {
      ok: false,
      status: 'failed',
      errorMessage: err instanceof Error ? err.message : String(err),
    };
  }

  const { userId } = await requireAdmin();

  try {
    const run = await readVidlabSystemRun({ userId, apiKey, runId });

    if (run.status === 'failed' || run.status === 'cancelled') {
      return {
        ok: false,
        status: 'failed',
        errorMessage: `Creator UGC ${run.status}: ${run.error?.message ?? run.error?.code ?? 'unknown'}`,
      };
    }
    // needs_input with an error.code means paused on a problem. The
    // most common is insufficient_credit — bubble it verbatim so the
    // admin can click through to add balance.
    if (run.status === 'needs_input' && run.error?.code) {
      return {
        ok: false,
        status: 'failed',
        errorMessage:
          `Creator UGC paused on ${run.error.code}: ${run.error.message ?? 'unknown'}.` +
          (run.error.code === 'insufficient_credit'
            ? ' Add credit at https://vidlab.ai/credits.'
            : ''),
      };
    }
    if (run.status === 'succeeded') {
      const videoUrl = run.output?.videos?.[0]?.url;
      if (!videoUrl) {
        return {
          ok: false,
          status: 'failed',
          errorMessage: 'Creator UGC succeeded but no video URL in output.',
        };
      }
      return { ok: true, status: 'completed', videoUrl };
    }
    // queued | running | needs_input (without error) | needs_approval
    return { ok: true, status: 'processing' };
  } catch (err) {
    if (err instanceof VidlabClientError) {
      return {
        ok: false,
        status: 'failed',
        errorMessage: `Poll error (${err.kind}): ${err.message}`,
      };
    }
    return {
      ok: false,
      status: 'failed',
      errorMessage: err instanceof Error ? err.message : String(err),
    };
  }
}
