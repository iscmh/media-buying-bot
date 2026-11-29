'use server';

import {
  getVidlabBalance,
  pollVidlabGeneration,
  submitVidlabGeneration,
  VidlabClientError,
  VIDLAB_MODELS,
  type VidlabGeneration,
} from '@mbb/ai-providers';
import { requireAdmin } from '@/lib/admin-gate';

/**
 * Polish-31 PIVOT 3 (31.0.11): admin-only raw UGC generator, DIRECT
 * vidlab-video-flash path.
 *
 * Why the rewrite: the Creator UGC SYSTEM run (used through 31.0.10)
 * chains 10-second vidlab-video-flash clips internally. Every clip
 * ends with a natural breathing beat / sigh; the system has no way to
 * suppress that at clip boundaries. Prompt tightening and script
 * sanitization cut the number of sighs but not the pattern — a sigh
 * every 6-10 seconds still landed in the delivered video.
 *
 * Direct vidlab-video-flash Talking Video mode generates ONE 10-second
 * clip with ONE natural start-to-end take. No internal chaining, no
 * boundary artifacts. Hard caps (SKILL.md / model doc):
 *   - script ≤ 25 words / 10 seconds — longer refused server-side
 *   - duration is exactly 10 seconds, always
 *   - cost is exactly 10 × $0.02 = $0.20 per clip, max_cost_usd 422s
 *     if a route can't fit
 *
 * Flow:
 *   1. ugc-image-1 → persona-locked start frame ($0.09)
 *   2. vidlab-video-flash Talking Video with the sanitized script as
 *      `input.text` and the start frame as `input.images[0]`, hard
 *      cap $0.25 ($0.20 base + headroom).
 *   3. Return gen id as videoId. Client polls until succeeded, gets
 *      the output URL.
 *
 * Total cost per ad: $0.09 + $0.20 = $0.29. Bounded, no runaway.
 *
 * For scripts > 25 words: we fail fast at submit time with an actionable
 * message. Multi-clip concat support will be a later PIVOT once we have
 * a VidLab-only ffmpeg path (no Replicate BYOK).
 *
 * Why env-var key: shared SaaS account, admin-only page. BYOK stays dead.
 */

const START_FRAME_POLL_MAX_ATTEMPTS = 10;
const START_FRAME_POLL_WAIT_SECONDS = 20;
/**
 * Talking-video poll wait, in seconds. The client calls
 * checkRawUgcStatusAction every ~5s; this long-poll holds each server
 * call up to 20s while VidLab renders the 10-second clip (typical
 * total 1-3 min end-to-end).
 */
const VIDEO_POLL_WAIT_SECONDS = 20;

/**
 * Max consecutive `vidlab_transient` poll errors we swallow. VidLab's
 * gateway occasionally 5xxs for a few seconds; the retry loop absorbs
 * those so the admin doesn't see the whole submit bomb on a single blip.
 */
const POLL_TRANSIENT_RETRIES = 3;
const POLL_TRANSIENT_BACKOFF_MS = [3_000, 6_000, 12_000];

/**
 * Minimum balance to attempt a run. Below $2 the start-frame ($0.09)
 * succeeds but the video pass stalls on insufficient_credit. No MAX
 * ceiling — admin spends what they fund. $0.29 per ad means $2 covers
 * ~7 ads.
 */
const MIN_SUBMIT_BALANCE_USD = 2.0;

/**
 * Hard cost cap for the start frame (ugc-image-1 is listed at $0.09;
 * $0.15 gives head-room without risking a surprise).
 */
const START_FRAME_MAX_COST_USD = 0.15;

/**
 * Hard cost cap for the talking-video clip. vidlab-video-flash is
 * priced at $0.02/sec × 10 sec = $0.20 flat; $0.25 covers rounding.
 * 422 refuses the call if a route can't fit.
 */
const TALKING_VIDEO_MAX_COST_USD = 0.25;

/**
 * vidlab-video-flash Talking Video hard cap: "Up to 10 seconds of
 * speech (about 25 words). ... A longer script is refused before
 * anything is held." We validate locally to give a clean error before
 * the HTTP call.
 */
const TALKING_VIDEO_MAX_WORDS = 25;

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Retry a VidLab call on `vidlab_transient` only (gateway 5xx /
 * network blip). Any other VidLab error kind rethrows immediately.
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
 * Strip punctuation / whitespace patterns that TTS stretches into
 * theatrical pauses. Even in direct single-clip mode this is useful
 * because the model still responds to ellipses and em-dashes as pause
 * cues inside the 10-second take.
 *   ...   → ,
 *   — / – → ,
 *   \n+   → single space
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

function countWords(script: string): number {
  // Split on whitespace, drop empties. Not perfect for contractions /
  // hyphenated words but matches the "~25 words" rule-of-thumb VidLab uses.
  return script.trim().split(/\s+/).filter(Boolean).length;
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
  /** Generation id. Named videoId for client-component compat. */
  videoId?: string;
  /** Start-frame image URL (handy for the admin to eyeball). */
  characterUrl?: string;
  /** Static label so the existing UI copy keeps reading. */
  voiceName?: string;
  errorMessage?: string;
}

/**
 * Submit: ugc-image-1 (sync-polled, ~10-30s) → vidlab-video-flash
 * Talking Video (returns a gen id to poll from the client).
 */
export async function submitRawUgcAction(input: SubmitRawUgcInput): Promise<SubmitRawUgcResult> {
  await requireAdmin();

  if (!input.gender || !input.ageRange || !input.ethnicity) {
    return { ok: false, errorMessage: 'Fill gender, age, and ethnicity.' };
  }
  if (!input.look?.trim()) return { ok: false, errorMessage: 'Describe the look.' };
  if (!input.script?.trim()) return { ok: false, errorMessage: 'Script is empty.' };

  const cleanScript = sanitizeScriptForTightDelivery(input.script);
  const words = countWords(cleanScript);
  if (words > TALKING_VIDEO_MAX_WORDS) {
    return {
      ok: false,
      errorMessage:
        `Script is ${words} words — vidlab-video-flash caps at ~${TALKING_VIDEO_MAX_WORDS} ` +
        `words (10 seconds of speech). Trim it. Long-form multi-clip support is on the ` +
        `roadmap but not shipped yet — one clean clip costs $0.20, we're not building ` +
        `a multi-clip pipeline until the single-clip path works end-to-end.`,
    };
  }

  let apiKey: string;
  try {
    apiKey = resolveVidlabApiKey();
  } catch (err) {
    return { ok: false, errorMessage: err instanceof Error ? err.message : String(err) };
  }

  const { userId } = await requireAdmin();

  // ───── Step 0: Balance sanity check ─────
  try {
    const bal = await withTransientRetry(() => getVidlabBalance({ userId, apiKey }));
    if (bal.balance_usd < MIN_SUBMIT_BALANCE_USD) {
      return {
        ok: false,
        errorMessage:
          `VidLab balance is $${bal.balance_usd.toFixed(2)} — below the ` +
          `$${MIN_SUBMIT_BALANCE_USD.toFixed(2)} minimum. Each ad costs ~$0.29 ` +
          `(start frame $0.09 + talking video $0.20). Top up at https://vidlab.ai/credits.`,
      };
    }
  } catch (err) {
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
        maxCostUsd: START_FRAME_MAX_COST_USD,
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

  // ───── Step 2: vidlab-video-flash Talking Video ─────
  // One 10-second take. input.text is the spoken script, input.images[0]
  // is the start frame. $0.20 hard cost, $0.25 cap for safety.
  try {
    const { generation } = await withTransientRetry(() =>
      submitVidlabGeneration({
        userId,
        apiKey,
        model: VIDLAB_MODELS.VIDEO_FLASH,
        input: {
          text: cleanScript,
          images: [startFrameUrl],
          aspect_ratio: '9:16',
        },
        maxCostUsd: TALKING_VIDEO_MAX_COST_USD,
      }),
    );
    return {
      ok: true,
      videoId: generation.id,
      characterUrl: startFrameUrl,
      voiceName: 'VidLab 1.5',
    };
  } catch (err) {
    if (err instanceof VidlabClientError) {
      return {
        ok: false,
        errorMessage: `Talking-video submit error (${err.kind}): ${err.message}`,
      };
    }
    return {
      ok: false,
      errorMessage: `Talking-video submit crashed: ${err instanceof Error ? err.message : String(err)}`,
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
 * Poll the talking-video generation. Returns the same 3-bucket shape
 * the old HeyGen/Creator-UGC versions did so the client component is
 * unchanged on the consumer side.
 */
export async function checkRawUgcStatusAction(generationId: string): Promise<CheckRawUgcResult> {
  await requireAdmin();
  if (!generationId) return { ok: false, status: 'failed', errorMessage: 'Missing generation id.' };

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
    const gen = await withTransientRetry(() =>
      pollVidlabGeneration({
        userId,
        apiKey,
        generationId,
        waitSeconds: VIDEO_POLL_WAIT_SECONDS,
      }),
    );
    if (gen.status === 'failed') {
      return {
        ok: false,
        status: 'failed',
        errorMessage: `Talking video failed: ${gen.error?.message ?? gen.error?.code ?? 'unknown'}`,
      };
    }
    if (gen.status === 'succeeded') {
      const videoUrl = pickGenerationOutputUrl(gen);
      if (!videoUrl) {
        return {
          ok: false,
          status: 'failed',
          errorMessage: 'Talking video succeeded but no output URL in response.',
        };
      }
      return { ok: true, status: 'completed', videoUrl };
    }
    // queued | running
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
