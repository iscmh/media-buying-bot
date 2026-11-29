'use server';

import {
  getVidlabBalance,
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
/**
 * Max consecutive `vidlab_transient` poll errors we'll swallow before
 * giving up. VidLab's gateway occasionally 502/503s for a few seconds
 * even when the underlying generation is healthy — a poll retry loop
 * absorbs those so the admin doesn't see the whole submit bomb on a
 * single blip. 3 retries at 3s/6s/12s backoff = up to 21s of cover.
 */
const POLL_TRANSIENT_RETRIES = 3;
const POLL_TRANSIENT_BACKOFF_MS = [3_000, 6_000, 12_000];

/**
 * Minimum balance to attempt a Creator UGC run. Below $2 the start-frame
 * ($0.09) succeeds but the Creator UGC pass stalls on insufficient_credit
 * before producing anything useful — guard against submitting onto an
 * empty account. No MAX ceiling: admin is spending their own money and
 * doesn't need a nanny telling them $20.37 is one cent too many.
 */
const MIN_SUBMIT_BALANCE_USD = 2.0;

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Retry a VidLab call on `vidlab_transient` only (gateway 5xx /
 * network blip / "VidLab API is not reachable right now"). Any other
 * VidLab error kind rethrows immediately so a real problem
 * (unauthorized, insufficient_credit, invalid_input, content_policy,
 * failed) surfaces to the admin instead of hiding behind backoff.
 */
async function withTransientRetry<T>(fn: () => Promise<T>): Promise<T> {
  let attempt = 0;
  while (true) {
    try {
      return await fn();
    } catch (err) {
      if (
        err instanceof VidlabClientError &&
        err.kind === 'vidlab_transient' &&
        attempt < POLL_TRANSIENT_RETRIES
      ) {
        await sleep(POLL_TRANSIENT_BACKOFF_MS[attempt] ?? 10_000);
        attempt++;
        continue;
      }
      throw err;
    }
  }
}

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

/**
 * Strip punctuation and whitespace patterns that VidLab's Creator UGC
 * TTS stretches into theatrical pauses / sighs / breathing beats:
 *   ...          → single comma (micro pause, not a 2s hold)
 *   —  –         → single comma (em/en dashes read as long pause)
 *   \n\n+        → single space (paragraph breaks become dramatic gaps)
 *   \n           → single space
 *   whitespace+  → single space
 *
 * Also normalizes trailing whitespace. Does NOT touch content: every
 * word the admin typed survives, only the pacing punctuation flattens.
 * Each of these knocks ~5-15% off the delivered length in testing.
 */
function sanitizeScriptForTightDelivery(script: string): string {
  return script
    .replace(/\.{2,}/g, ',') // ... → ,
    .replace(/[—–]/g, ',') // em/en dashes → ,
    .replace(/[\r\n]+/g, ' ') // all line breaks → space
    .replace(/[ \t]+/g, ' ') // collapse whitespace
    .replace(/\s+([,.!?;:])/g, '$1') // no space before punctuation
    .replace(/,{2,}/g, ',') // kill double commas from the above
    .trim();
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

  // ───── Step 0: Balance sanity check ─────
  // Only enforce the MIN — refuse to submit onto a near-empty account
  // where the run would stall out partway. No MAX ceiling: whatever the
  // admin funded the account with is their call to spend.
  try {
    const bal = await withTransientRetry(() => getVidlabBalance({ userId, apiKey }));
    if (bal.balance_usd < MIN_SUBMIT_BALANCE_USD) {
      return {
        ok: false,
        errorMessage:
          `VidLab balance is $${bal.balance_usd.toFixed(2)} — below the ` +
          `$${MIN_SUBMIT_BALANCE_USD.toFixed(2)} minimum needed to attempt a ` +
          `Creator UGC run. Add credit at https://vidlab.ai/credits.`,
      };
    }
    if (bal.deposits_paused) {
      // Not a blocker — existing balance still works. Noted for debugging.
      console.warn(
        `[raw-ugc] VidLab deposits_paused: true (balance $${bal.balance_usd.toFixed(2)})`,
      );
    }
  } catch (err) {
    // Balance check is a nice-to-have, not a hard gate. If VidLab's
    // /v1/balance is down, let the actual submit proceed — the user
    // explicitly doesn't want a pre-check blocking their work.
    console.warn(
      `[raw-ugc] Balance pre-check skipped: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  // ───── Step 1: ugc-image-1 start frame ─────
  let startFrameUrl: string;
  try {
    const { generation } = await withTransientRetry(() =>
      submitVidlabGeneration({
        userId,
        apiKey,
        model: VIDLAB_MODELS.UGC_IMAGE,
        input: {
          prompt: personaToImagePrompt(input),
          aspect_ratio: '9:16',
        },
        maxCostUsd: 0.15,
      }),
    );

    let resolvedUrl: string | null = null;
    for (let attempt = 0; attempt < START_FRAME_POLL_MAX_ATTEMPTS; attempt++) {
      const gen = await withTransientRetry(() =>
        pollVidlabGeneration({
          userId,
          apiKey,
          generationId: generation.id,
          waitSeconds: START_FRAME_POLL_WAIT_SECONDS,
        }),
      );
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
  // No max_price_usd: it's a no-op on system-runs per SKILL.md. The
  // only budget guard is the Step 0 balance pre-check above — the
  // run WILL spend whatever it costs to finish, up to the balance.
  // In normal conditions that's $5-10 for a 30-60s ad.
  try {
    // Two-pronged anti-pause attack:
    //   1. SANITIZE the script: strip ellipses, em-dashes, line breaks,
    //      and double whitespace — these are the punctuation patterns
    //      TTS stretches into theatrical holds.
    //   2. STRONG prompt wording telling VidLab to speak flat-out fast.
    //
    // Prompt wording alone (31.0.9) cut sighs but didn't eliminate them.
    // The script still had ellipses and dashes from the admin's typing;
    // VidLab honored those as pause markers. Sanitizing is the fix the
    // prompt can't reach.
    const cleanScript = sanitizeScriptForTightDelivery(input.script);
    const promptLine =
      `Creator UGC ad, filmed selfie-style on a phone by the creator shown ` +
      `in the reference image. SPEAKING STYLE IS MANDATORY: deliver the ` +
      `script at a fast, flat, conversational pace like a real person ` +
      `recording a quick selfie video for their followers. ABSOLUTELY NO ` +
      `sighs, NO dramatic breathing, NO long pauses between sentences, NO ` +
      `theatrical emphasis, NO slowing down for effect. Run every sentence ` +
      `straight into the next one with only a brief comma-length beat. ` +
      `Keep the energy upbeat and the pace brisk the entire time. ` +
      `Persona: ${input.ageRange} ${input.ethnicity} ${input.gender}, ${input.look.trim()}.`;
    const run = await withTransientRetry(() =>
      submitVidlabSystemRun({
        userId,
        apiKey,
        system: VIDLAB_SYSTEMS.CREATOR_UGC,
        prompt: promptLine,
        mode: 'pipeline',
        // Force the cheapest internal model (vidlab-video-flash, $0.02/sec).
        // Without this, VidLab picks the default `balanced` or `quality` tier
        // which can route to VidLab 2 ($0.221/sec) or Veo 3.1 ($0.20/sec) —
        // that's how an 80-second clip burned $18.21 on 11/29/2026. On
        // `fast`, 60s of talking-head = $1.20; even a 3-minute script
        // tops out around $3.60.
        media: 'fast',
        // Belt-and-braces: pipeline mode already implies no checkpoints,
        // but set checkpoints:'none' explicitly so a VidLab server-side
        // regression on pipeline doesn't resurrect the frame/clip pauses.
        checkpoints: 'none',
        inputs: {
          script: cleanScript,
          images: [startFrameUrl],
          aspect_ratio: '9:16',
        },
      }),
    );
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
    const run = await withTransientRetry(() => readVidlabSystemRun({ userId, apiKey, runId }));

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
    // ───── DO NOT AUTO-APPROVE ─────
    // SKILL.md says pipeline mode "no checkpoints, no questions, and an
    // optional webhook_url told when it ends" — so a needs_approval in
    // pipeline mode is an anomaly, not an expected pause. VidLab system
    // runs have NO API-side cost cap (max_price_usd is ignored); the
    // 31.0.4 auto-approve with runRest:true let a run burn $8.27 to
    // completion on 11/29/2026 before the balance ran out.
    //
    // Keep auto-approve off. Admin can review and approve manually in
    // VidLab's own UI where the live cost is visible.
    if (run.status === 'needs_approval') {
      return {
        ok: false,
        status: 'failed',
        errorMessage:
          `Creator UGC paused on a checkpoint (run ${runId}) even though ` +
          `submitted in pipeline mode. Open https://vidlab.ai/runs/${runId} to ` +
          `review the live cost and approve manually. Programmatic approve is ` +
          `disabled — system runs have no API cost cap.`,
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
    // queued | running | needs_input (without error)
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
