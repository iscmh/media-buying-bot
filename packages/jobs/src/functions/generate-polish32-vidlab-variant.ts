/**
 * Polish-31.0.72 full-refactor: single-model VidLab wan-4-preview
 * variant worker.
 *
 * One Inngest invocation = one variant render:
 *   1. ugc-image-1 $0.09 start-frame image anchored on the persona
 *   2. chunkScriptByWords(script, 112) → N clips
 *   3. For each chunk, submit wan-4-preview with per-chunk duration
 *      (sized to ~0.4s/word + 2s padding, clamped 4-45s)
 *   4. Poll each chunk until succeeded (up to 40 × 60s per clip)
 *   5. 480p → 1080p upscale via vidlab-video-upscaler (per-clip, parallel)
 *      with 480p fallback on failure or timeout
 *   6. ffmpeg trim-and-concat, silence-strip, upload composite
 *   7. Persist generated_creatives row + patch parent metadata
 *   8. Fire `generation/polish32-vidlab-variant.completed`
 *
 * Alibaba HappyWan / Black Falcon in preview on VidLab. 45s max per
 * clip at 480p ($0.025/s) with native synced audio. Chinese-origin
 * model → permissive content policy (no Meta filter), which is the
 * escape hatch for survey-rewards / bizopp scripts.
 *
 * Why env-var VIDLAB_API_KEY: single-key SaaS, no BYOK.
 */
import { Buffer } from 'node:buffer';
import {
  submitVidlabGeneration,
  pollVidlabGeneration,
  VidlabClientError,
  VIDLAB_MODELS,
  type VidlabGeneration,
} from '@mbb/ai-providers';
import { removeSilencesFromMp4, trimAndConcatVideos } from '../lib/video-compress';
import { uploadGeneratedVideoFromBuffer } from '../lib/storage';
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
import type { Polish28VariationEntry } from '../lib/polish28-variations-prompt';

console.log(
  `[jobs.generate-polish32-vidlab-variant] cold start — POLISH_VERSION=${POLISH_VERSION}`,
);

/** Image-gen (ugc-image-1) is a per-image call, usually ~30s. */
const IMAGE_POLL_MAX_ATTEMPTS = 12;

/** Per-clip poll wait seconds (long-poll). */
const CLIP_POLL_WAIT_SECONDS = 60;

/** Wan preview capacity is limited; 45s clips can take 15-30 min to
 * render during peak times. 40 × 60s = 40min per clip ceiling. */
const WAN_POLL_MAX_ATTEMPTS = 40;

export type UgcModelChoice = 'wan-4-preview';

export interface Polish32VidlabVariantEventPayload {
  jobId: string;
  userId: string;
  variantIndex: number;
  entry: Polish28VariationEntry;
  aspectRatio?: '9:16' | '16:9' | '1:1' | '4:5';
  modelChoice?: UgcModelChoice;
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

/** Sentence-aware word-count chunker.
 *
 * Polish-31.0.81: rebalances across the minimum-required number of
 * chunks instead of greedy-filling. For a 320-word script with
 * maxWordsPerChunk=112, old behavior was [112, 112, 96] (plus a
 * stubby final clip). New behavior: numChunks = ceil(320/112) = 3,
 * target = ceil(320/3) = 107, producing [~107, ~107, ~106] — three
 * roughly-equal clips of ~43s each instead of two 45s + one short.
 * Total seconds / cost unchanged; the final video just reads better
 * without a dangling tail clip. */
function chunkScriptByWords(script: string, maxWordsPerChunk: number): string[] {
  const trimmed = script.trim();
  if (!trimmed) return [];
  const sentenceMatches = trimmed.match(/[^.!?]+[.!?]+/g);
  const sentences =
    sentenceMatches && sentenceMatches.length > 0
      ? sentenceMatches.map((s) => s.trim()).filter(Boolean)
      : [trimmed];
  const wc = (s: string) => s.split(/\s+/).filter(Boolean).length;
  const totalWords = sentences.reduce((sum, s) => sum + wc(s), 0);
  const numChunks = Math.max(1, Math.ceil(totalWords / maxWordsPerChunk));
  const targetWordsPerChunk = Math.ceil(totalWords / numChunks);
  const chunks: string[] = [];
  let current: string[] = [];
  let currentWords = 0;
  for (const sentence of sentences) {
    const sw = wc(sentence);
    if (sw > maxWordsPerChunk) {
      if (current.length > 0) {
        chunks.push(current.join(' '));
        current = [];
        currentWords = 0;
      }
      const words = sentence.split(/\s+/).filter(Boolean);
      for (let i = 0; i < words.length; i += maxWordsPerChunk) {
        chunks.push(words.slice(i, i + maxWordsPerChunk).join(' '));
      }
      continue;
    }
    if (currentWords + sw > targetWordsPerChunk && current.length > 0) {
      chunks.push(current.join(' '));
      current = [];
      currentWords = 0;
    }
    current.push(sentence);
    currentWords += sw;
  }
  if (current.length > 0) chunks.push(current.join(' '));
  while (chunks.length > 20) {
    const last = chunks.pop()!;
    chunks[chunks.length - 1] = chunks[chunks.length - 1] + ' ' + last;
  }
  return chunks;
}

export { chunkScriptByWords };

/** Prompt for Alibaba Wan 4 Preview (also Meta Muse Video 2 heritage).
 * The user's 8-section UGC direction stack: conversational oversharing
 * tone, natural voice inflection, imperfect speech, speed variation,
 * eye movement, micro-expressions, busy hands, real skin. Also
 * front-loads EXACT character-consistency language so Wan locks to
 * @Image 1's face across every chunk instead of regenerating. */
function buildMuseVideoPrompt(
  persona: Polish28VariationEntry['persona'],
  chunkText: string,
): string {
  return [
    `## THE PERSON (lock to @Image 1 — DO NOT drift)`,
    ``,
    `The person in this clip is the EXACT SAME ${persona.age_range} ${persona.ethnicity} ${persona.gender} shown in @Image 1 — SAME face, SAME hair, SAME clothing, SAME room, SAME lighting as @Image 1. Match @Image 1's identity pixel-for-pixel across every frame of this clip. Do NOT substitute, do not regenerate the face, do not change hair/outfit/background.`,
    ``,
    `Visible pores. Visible blemishes. Uneven skin. Skin that matches the age (${persona.age_range}) — NOT airbrushed, NOT filtered, NOT a Hollywood smooth-skin look. Real human texture.`,
    ``,
    `## THE SHOT`,
    ``,
    `Selfie-camera talking-head, phone held at arm's length, 9:16 vertical. Amateur phone-camera framing, slightly off-center, natural indoor lighting (bedroom or living room window light, not studio). Frame stays on her face and upper chest for the whole clip. No cutaways, no scene changes, no B-roll, no text overlays, no camera cuts.`,
    ``,
    `## THE TONE`,
    ``,
    `CONVERSATIONAL — like she's talking to her closest friend, slightly nervous-excited, whispering like a cheeky debrief about a secret. She is NOT presenting, NOT selling, NOT performing for an audience. She is OVERSHARING details as if she's about to drop a piece of gossip only her best friend would hear. Think: the tone of a voice memo sent to one specific person, not a commercial.`,
    ``,
    `## VOICE INFLECTION (this is huge — flat delivery is the instant AI giveaway)`,
    ``,
    `Natural voice inflection throughout: pitch rises at the end of questions, random words get emphasis, volume drops for side comments / asides, speeds up when excited, slows down for the punchline, brief laughs mid-sentence, pauses while gathering thoughts or finding the next word, natural breathing between phrases, small lip smacks, occasional sighs that are genuine not theatrical. People do NOT speak at one volume, one speed, or one pitch — the delivery must vary constantly.`,
    ``,
    `## IMPERFECT SPEECH`,
    ``,
    `Conversational speech patterns throughout: natural fillers ("um", "like", "wait", "okay so", "right"), self-interruptions, ADHD-brain restarts mid-sentence, unfinished thoughts that trail off, talking over a brief laugh. She is NOT a trained speaker. She stumbles slightly. She course-corrects. This is a Tuesday-afternoon voice memo, not a rehearsed take.`,
    ``,
    `## SPEED`,
    ``,
    `Regular person filming on a Tuesday — talking fast, sometimes rushed, not annunciating every word carefully. The pacing reflects a real person who has something to say and wants to get it out. Vary rhythm: fast through setup, slow through the key reveals, fast again through the close.`,
    ``,
    `## EYES`,
    ``,
    `Eyes dart around. She glances away mid-thought (looking up or to the side as she thinks), eyes widen when she's emphasizing something, she looks away and back at the camera when multi-tasking or gathering thoughts. Eye contact with camera is intermittent, not fixed. Real people don't stare into a lens.`,
    ``,
    `## FACE (micro-expressions)`,
    ``,
    `Micro-expressions throughout: eyebrow raises, lip presses, nose scrunches, half-smile right before she drops a joke (the reaction shows on her face a split second BEFORE the words come out of her mouth). Her face is doing work the whole clip, not just her mouth.`,
    ``,
    `## HANDS (busy = real)`,
    ``,
    `Busy hands = real person. People are always fidgety on camera. She tucks hair behind her ear, touches her face, gestures with one hand to emphasize points, points at the camera when she's dropping a punchline. Hands never rest flat for more than a few seconds.`,
    ``,
    `## WHAT SHE SAYS`,
    ``,
    `She says exactly these words, in the conversational nervous-excited oversharing tone described above, with all the voice inflection + imperfect speech + eye darts + micro-expressions + busy hands going at once:`,
    ``,
    `"${chunkText}"`,
    ``,
    `Deliver the script verbatim but ADD natural human color on top — the fillers, the pauses, the laughs, the self-interruptions — as if the person is really saying it to a friend right now, on a Tuesday, in her bedroom, slightly rushed because her wife will be home soon.`,
  ].join('\n');
}

function personaToImagePrompt(persona: Polish28VariationEntry['persona']): string {
  return (
    `A ${persona.age_range} ${persona.ethnicity} ${persona.gender}, ` +
    `${persona.look}, holding their phone at arm's length as if about to overshare a secret to their closest friend, ` +
    `shot on a phone, selfie framing, 9:16 vertical, ` +
    `slightly nervous-excited expression — eyebrows raised a touch, half-smile like she just thought of something, mouth parted as if about to speak, ` +
    `caught mid-thought the moment before she starts talking, ` +
    `REAL skin — visible pores, natural blemishes, uneven texture, age-appropriate wrinkles if applicable, NO airbrush, NO filter, NO Hollywood smooth-skin, ` +
    `natural indoor lighting (bedroom window light or warm lamp — NOT studio, NOT ring light), ` +
    `amateur phone-camera look with slight softness, ` +
    `NOT a commercial actor, NOT an energetic influencer, NOT performing, ` +
    `just a real person about to drop a cheeky debrief to a friend.`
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

function pickGenerationOutputUrl(gen: VidlabGeneration): string | null {
  return gen.outputs?.[0]?.url ?? null;
}

export const generatePolish32VidlabVariant = inngest.createFunction(
  {
    id: 'generate-polish32-vidlab-variant',
    name: 'Polish-32: single variant render (VidLab wan-4-preview)',
    retries: 1,
    onFailure: logInngestFailure,
  },
  { event: 'generation/polish32-vidlab-variant.requested' },
  async ({ event, step }) => {
    const data = event.data as Polish32VidlabVariantEventPayload;
    const { jobId, userId, variantIndex, entry } = data;
    const aspectRatio = data.aspectRatio ?? '9:16';
    const stepSuffix = `v${variantIndex}`;
    console.log('[worker:polish32-variant] start', { jobId, variantIndex, aspectRatio });

    try {
      // ───── Step 1: Generate the persona-locked start frame ─────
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
      }
      if (!startFrameUrl) {
        throw new Error(
          `variant ${variantIndex} ugc-image-1 did not finish within ${IMAGE_POLL_MAX_ATTEMPTS} polls`,
        );
      }

      // ═════════════════════════════════════════════════════════════════
      // Alibaba Wan 4 Preview via VidLab
      // ═════════════════════════════════════════════════════════════════
      const WAN_MIN_SEC = 4;
      const WAN_MAX_SEC = 45;
      const WAN_WORDS_PER_CHUNK = 112; // ~2.5 wps × 45s
      const WAN_RESOLUTION: '480p' | '720p' | '1080p' = '480p';
      const WAN_ASPECT: '9:16' | '16:9' = aspectRatio === '16:9' ? '16:9' : '9:16';
      const durationForChunk = (text: string): number => {
        const words = text.split(/\s+/).filter(Boolean).length;
        const raw = Math.ceil(words / 2.5) + 2;
        return Math.max(WAN_MIN_SEC, Math.min(WAN_MAX_SEC, raw));
      };

      // Step 3: chunk script by word count.
      const chunks = await guardedStepRun(step, `chunk-wan-${stepSuffix}`, async () => {
        const split = chunkScriptByWords(entry.script, WAN_WORDS_PER_CHUNK);
        if (split.length === 0) {
          throw new Error(`variant ${variantIndex} script empty after chunking`);
        }
        const durations = split.map(durationForChunk);
        return safeInngestStepReturn({
          chunks: split,
          durations,
          count: split.length,
        });
      });
      const clipCount = chunks.count;
      console.log(
        `[polish32-vidlab-variant] v${variantIndex} wan-4-preview chunked into ` +
          `${chunks.count} clips: ` +
          (chunks.durations as number[]).map((d: number, i: number) => `#${i}=${d}s`).join(', '),
      );

      // Step 4: Submit all chunks in parallel.
      const clipSubmits: Array<{ chunkIndex: number; generationId: string }> = [];
      for (let ci = 0; ci < chunks.chunks.length; ci++) {
        const chunkText = chunks.chunks[ci]!;
        const clipDuration = (chunks.durations as number[])[ci]!;
        const perClipMaxCost = Math.max(0.15, clipDuration * 0.025 * 1.15);
        const sub = await guardedStepRun(step, `submit-wan-${stepSuffix}-c${ci}`, async () => {
          const apiKey = resolveVidlabApiKey();
          try {
            const { generation } = await submitVidlabGeneration({
              userId,
              apiKey,
              model: 'wan-4-preview',
              input: {
                prompt: buildMuseVideoPrompt(entry.persona, chunkText),
                resolution: WAN_RESOLUTION,
                aspect_ratio: WAN_ASPECT,
                duration: clipDuration,
                generate_audio: true,
                images: [startFrameUrl],
                image_mode: 'reference',
              },
              maxCostUsd: perClipMaxCost,
              generationJobId: jobId,
            });
            return safeInngestStepReturn({
              chunkIndex: ci,
              generationId: generation.id,
            });
          } catch (err) {
            const message = err instanceof VidlabClientError ? err.message : String(err);
            throw new Error(`submit-wan c${ci}: ${message}`);
          }
        });
        clipSubmits.push(sub);
      }

      // Step 5a: Poll each clip until succeeded.
      const clipVideoUrls: string[] = new Array(clipSubmits.length);
      for (const sub of clipSubmits) {
        let finalUrl: string | null = null;
        for (let attempt = 0; attempt < WAN_POLL_MAX_ATTEMPTS; attempt++) {
          const pollResult = await guardedStepRun(
            step,
            `poll-wan-${stepSuffix}-c${sub.chunkIndex}-${attempt}`,
            async () => {
              const apiKey = resolveVidlabApiKey();
              try {
                const gen = await pollVidlabGeneration({
                  userId,
                  apiKey,
                  generationId: sub.generationId,
                  waitSeconds: CLIP_POLL_WAIT_SECONDS,
                  generationJobId: jobId,
                });
                return safeInngestStepReturn({
                  status: gen.status,
                  url: gen.outputs?.[0]?.url ?? null,
                  errorMessage: gen.error?.message ?? null,
                  errorCode: gen.error?.code ?? null,
                  errorReason: gen.error?.reason ?? null,
                  errorRaw: gen.error ? JSON.stringify(gen.error).slice(0, 500) : null,
                });
              } catch (err) {
                if (err instanceof VidlabClientError && err.kind === 'vidlab_transient') {
                  console.warn(
                    `[polish32-vidlab-variant] v${variantIndex} poll-wan ` +
                      `c${sub.chunkIndex} transient (${err.status}): ${err.message} — ` +
                      `treating as still-running, will re-poll`,
                  );
                  return safeInngestStepReturn({
                    status: 'running' as const,
                    url: null as string | null,
                    errorMessage: null as string | null,
                    errorCode: null as string | null,
                    errorReason: null as string | null,
                    errorRaw: null as string | null,
                  });
                }
                const message = err instanceof VidlabClientError ? err.message : String(err);
                throw new Error(`poll-wan c${sub.chunkIndex}: ${message}`);
              }
            },
          );
          if (pollResult.status === 'failed') {
            throw new Error(
              `variant ${variantIndex} wan-4-preview clip ${sub.chunkIndex} failed: ` +
                `${pollResult.errorMessage ?? pollResult.errorCode ?? 'unknown'}` +
                (pollResult.errorReason ? ` [reason: ${pollResult.errorReason}]` : '') +
                (pollResult.errorRaw ? ` [raw: ${pollResult.errorRaw}]` : ''),
            );
          }
          if (pollResult.status === 'succeeded') {
            if (!pollResult.url) {
              throw new Error(
                `variant ${variantIndex} wan-4-preview clip ${sub.chunkIndex} succeeded but no url`,
              );
            }
            finalUrl = pollResult.url;
            break;
          }
        }
        if (!finalUrl) {
          throw new Error(
            `variant ${variantIndex} wan-4-preview clip ${sub.chunkIndex} did not finish within ` +
              `${WAN_POLL_MAX_ATTEMPTS} × ${CLIP_POLL_WAIT_SECONDS}s`,
          );
        }
        clipVideoUrls[sub.chunkIndex] = finalUrl;
      }

      // Step 5b: Upscale (parallel) + download + concat + silence-strip + upload.
      // Polish-31.0.80: track per-clip outcome so the Runs page can
      // show whether the final video is truly 1080p or silently fell
      // back to 480p. Shape pinned in the UI reader.
      type UpscaleOutcome = {
        clipIndex: number;
        outcome: 'succeeded' | 'timed_out' | 'errored' | 'disabled';
        elapsedMs?: number;
        errorMessage?: string;
        sourceUrl: string;
        upscaledUrl: string | null;
        usedUrl: string;
      };
      const upscaleEnabled = process.env.WAN_DISABLE_UPSCALE !== 'true';
      const upscaleResult = await guardedStepRun(
        step,
        `wan-upscale-concat-${stepSuffix}`,
        async () => {
          const apiKey = resolveVidlabApiKey();

          const upscaledUrls: string[] = new Array(clipVideoUrls.length);
          const outcomes: UpscaleOutcome[] = new Array(clipVideoUrls.length);
          if (!upscaleEnabled) {
            console.log(
              `[polish32-vidlab-variant] v${variantIndex} upscale SKIPPED (WAN_DISABLE_UPSCALE=true)`,
            );
            for (let i = 0; i < clipVideoUrls.length; i++) {
              const src = clipVideoUrls[i]!;
              upscaledUrls[i] = src;
              outcomes[i] = {
                clipIndex: i,
                outcome: 'disabled',
                sourceUrl: src,
                upscaledUrl: null,
                usedUrl: src,
              };
            }
          } else {
            await Promise.all(
              clipVideoUrls.map(async (sourceUrl, ci) => {
                const clipDuration = (chunks.durations as number[])[ci]!;
                const upscaleStartMs = Date.now();
                // Polish-31.0.80: bumped 8m → 12m. The whole function
                // has Vercel maxDuration = 800s / 13.3m so we can't
                // raise further without risking a hard Vercel kill.
                const UPSCALE_HARD_TIMEOUT_MS = 12 * 60 * 1000;
                try {
                  console.log(
                    `[polish32-vidlab-variant] v${variantIndex} upscale c${ci} SUBMIT ` +
                      `(duration=${clipDuration}s, source=${sourceUrl.slice(0, 80)}...)`,
                  );
                  const { generation } = await submitVidlabGeneration({
                    userId,
                    apiKey,
                    model: 'vidlab-video-upscaler',
                    input: {
                      resolution: '1080p',
                      duration: clipDuration,
                      video: sourceUrl,
                    },
                    maxCostUsd: Math.max(0.1, clipDuration * 0.01 * 1.3),
                    generationJobId: jobId,
                  });
                  console.log(
                    `[polish32-vidlab-variant] v${variantIndex} upscale c${ci} submitted ` +
                      `gen=${generation.id} status=${generation.status}`,
                  );
                  let pollCount = 0;
                  while (Date.now() - upscaleStartMs < UPSCALE_HARD_TIMEOUT_MS) {
                    try {
                      const gen = await pollVidlabGeneration({
                        userId,
                        apiKey,
                        generationId: generation.id,
                        waitSeconds: 30,
                        generationJobId: jobId,
                      });
                      pollCount += 1;
                      const elapsedS = Math.round((Date.now() - upscaleStartMs) / 1000);
                      console.log(
                        `[polish32-vidlab-variant] v${variantIndex} upscale c${ci} poll#${pollCount} ` +
                          `status=${gen.status} elapsed=${elapsedS}s`,
                      );
                      if (gen.status === 'succeeded' && gen.outputs?.[0]?.url) {
                        const url = gen.outputs[0].url;
                        upscaledUrls[ci] = url;
                        outcomes[ci] = {
                          clipIndex: ci,
                          outcome: 'succeeded',
                          elapsedMs: Date.now() - upscaleStartMs,
                          sourceUrl,
                          upscaledUrl: url,
                          usedUrl: url,
                        };
                        console.log(
                          `[polish32-vidlab-variant] v${variantIndex} upscaled c${ci} 480p → 1080p ` +
                            `in ${elapsedS}s`,
                        );
                        return;
                      }
                      if (gen.status === 'failed') {
                        const msg = gen.error?.message ?? 'unknown';
                        console.warn(
                          `[polish32-vidlab-variant] v${variantIndex} upscale c${ci} failed: ` +
                            `${msg} — falling back to 480p`,
                        );
                        upscaledUrls[ci] = sourceUrl;
                        outcomes[ci] = {
                          clipIndex: ci,
                          outcome: 'errored',
                          elapsedMs: Date.now() - upscaleStartMs,
                          errorMessage: msg.slice(0, 500),
                          sourceUrl,
                          upscaledUrl: null,
                          usedUrl: sourceUrl,
                        };
                        return;
                      }
                    } catch (pollErr) {
                      if (
                        pollErr instanceof VidlabClientError &&
                        pollErr.kind === 'vidlab_transient'
                      ) {
                        continue;
                      }
                      throw pollErr;
                    }
                  }
                  console.warn(
                    `[polish32-vidlab-variant] v${variantIndex} upscale c${ci} timed out after ` +
                      `${UPSCALE_HARD_TIMEOUT_MS / 60000}min — falling back to 480p`,
                  );
                  upscaledUrls[ci] = sourceUrl;
                  outcomes[ci] = {
                    clipIndex: ci,
                    outcome: 'timed_out',
                    elapsedMs: Date.now() - upscaleStartMs,
                    sourceUrl,
                    upscaledUrl: null,
                    usedUrl: sourceUrl,
                  };
                } catch (err) {
                  const msg = err instanceof Error ? err.message : String(err);
                  console.warn(
                    `[polish32-vidlab-variant] v${variantIndex} upscale c${ci} threw: ` +
                      `${msg} — falling back to 480p`,
                  );
                  upscaledUrls[ci] = sourceUrl;
                  outcomes[ci] = {
                    clipIndex: ci,
                    outcome: 'errored',
                    elapsedMs: Date.now() - upscaleStartMs,
                    errorMessage: msg.slice(0, 500),
                    sourceUrl,
                    upscaledUrl: null,
                    usedUrl: sourceUrl,
                  };
                }
              }),
            );
          }

          const bufs: Array<{
            buffer: Buffer;
            trimEnd?: number;
            inputDurationSeconds?: number;
          }> = [];
          for (let i = 0; i < upscaledUrls.length; i++) {
            const url = upscaledUrls[i]!;
            const res = await fetch(url);
            if (!res.ok) {
              throw new Error(`Download wan clip ${i} failed: HTTP ${res.status}`);
            }
            const buffer = Buffer.from(await res.arrayBuffer());
            const isLast = i === upscaledUrls.length - 1;
            const clipDuration = (chunks.durations as number[])[i]!;
            const shouldTrim = !isLast && clipDuration >= 6;
            bufs.push({
              buffer,
              ...(shouldTrim ? { trimEnd: 0.5, inputDurationSeconds: clipDuration } : {}),
            });
          }
          const concat = await trimAndConcatVideos(bufs);
          if (!concat.wasConcatenated && bufs.length > 1) {
            throw new Error(
              `Local ffmpeg concat failed: ${concat.error ?? 'unknown'} (${bufs.length} clips)`,
            );
          }
          const stripped = await removeSilencesFromMp4(concat.buffer, {
            minSilenceSec: 1.2,
            thresholdDb: -30,
          });
          if (stripped.wasProcessed) {
            console.log(
              `[polish32-vidlab-variant] v${variantIndex} wan silence-strip removed ` +
                `${stripped.numCuts} gaps totaling ${stripped.silencesRemovedMs}ms`,
            );
          }
          const r = await uploadGeneratedVideoFromBuffer({
            userId,
            jobId,
            buffer: stripped.buffer,
            filename: `polish32-var${variantIndex}-wan-4-preview`,
          });
          return safeInngestStepReturn({
            path: r.path,
            publicUrl: r.publicUrl,
            sizeBytes: r.sizeBytes,
            upscaleOutcomes: outcomes,
          });
        },
      );
      const uploaded = upscaleResult;
      const upscaleOutcomes = (upscaleResult.upscaleOutcomes ?? []) as UpscaleOutcome[];

      // Polish-31.0.80: aggregate per-clip outcomes → summary + raw list,
      // written to metadata so the Runs page can show a 1080p quality
      // indicator instead of users guessing from the final render.
      const summaryCounts = upscaleOutcomes.reduce(
        (acc, o) => {
          acc[o.outcome] = (acc[o.outcome] ?? 0) + 1;
          return acc;
        },
        {} as Record<string, number>,
      );
      const totalClips = upscaleOutcomes.length;
      const succeededClips = summaryCounts['succeeded'] ?? 0;
      const timedOutClips = summaryCounts['timed_out'] ?? 0;
      const erroredClips = summaryCounts['errored'] ?? 0;
      const disabledClips = summaryCounts['disabled'] ?? 0;
      const overallStatus: 'all_succeeded' | 'partial_fallback' | 'all_failed' | 'disabled' =
        disabledClips === totalClips && totalClips > 0
          ? 'disabled'
          : succeededClips === totalClips && totalClips > 0
            ? 'all_succeeded'
            : succeededClips === 0
              ? 'all_failed'
              : 'partial_fallback';
      const upscaleSummary = {
        totalClips,
        succeededClips,
        timedOutClips,
        erroredClips,
        disabled: overallStatus === 'disabled',
        overallStatus,
      };
      console.log(
        `[polish32-vidlab-variant] v${variantIndex} upscale summary: ${JSON.stringify(upscaleSummary)}`,
      );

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
      // Wan 4 Preview @ 480p ($0.025/s) + VidLab 1080p upscale ($0.01/s).
      // Rough estimate: mean 24s/clip (mix of full-length + short tail clips).
      const variantCost = startFrameCostUsd + clipCount * 24 * (0.025 + 0.01);
      await guardedStepRun(step, `patch-meta-${stepSuffix}`, async () => {
        await patchMetadata(jobId, {
          [`polish32_var_${variantIndex}_status`]: 'completed',
          [`polish32_var_${variantIndex}_persona`]: entry.persona,
          [`polish32_var_${variantIndex}_model_choice`]: 'wan-4-preview',
          [`polish32_var_${variantIndex}_start_frame_url`]: startFrameUrl,
          [`polish32_var_${variantIndex}_video_url`]: uploaded.publicUrl,
          [`polish32_var_${variantIndex}_clip_count`]: clipCount,
          [`polish32_var_${variantIndex}_cost_usd_estimated`]: variantCost,
          // Polish-31.0.80: upscale status visibility
          [`polish32_variant_${variantIndex}_upscale_outcomes`]: upscaleOutcomes,
          [`polish32_variant_${variantIndex}_upscale_summary`]: upscaleSummary,
        });
        return safeInngestStepReturn({ ok: true });
      });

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
      const errorMessage = err instanceof Error ? err.message : String(err);
      const errorStack = err instanceof Error ? err.stack : undefined;
      console.error(`[worker:polish32-variant] failed`, {
        jobId,
        variantIndex,
        error: errorMessage,
      });
      // Polish-31.0.76: also write a shared lastError slot (not just
      // the per-variant polish32_var_{i}_error) so the Runs page can
      // render the first failure without having to probe every
      // possible variant key.
      try {
        await patchMetadata(jobId, {
          [`polish32_var_${variantIndex}_status`]: 'failed',
          [`polish32_var_${variantIndex}_error`]: errorMessage.slice(0, 500),
          lastError: {
            step: `polish32-variant:v${variantIndex}`,
            message: errorMessage.slice(0, 2000),
            stack: errorStack?.slice(0, 4000),
            variantIndex,
            timestamp: new Date().toISOString(),
            origin: 'worker',
          },
        });
      } catch (metaErr) {
        console.error(
          `[worker:polish32-variant] secondary metadata-write failed jobId=${jobId}:${variantIndex}`,
          metaErr instanceof Error ? metaErr.message : String(metaErr),
        );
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
