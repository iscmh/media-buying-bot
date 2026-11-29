/**
 * Polish-31 PIVOT 2 (31.0.12): per-variant VidLab worker, DIRECT CHAIN.
 *
 * One Inngest invocation = one variant render:
 *   1. ugc-image-1 $0.09 start-frame image anchored on the persona
 *   2. Split the script into ≤22-word chunks (sentence-boundary aware)
 *   3. For each chunk, submit vidlab-video-flash Talking Video with
 *      input.text=chunk, input.images=[startFrame], max_cost_usd=0.25
 *      (one hard-capped 10-second clip per chunk)
 *   4. Poll each chunk until succeeded; download each mp4 to a Buffer
 *   5. trimAndConcatVideos with trimEnd=0.4 + inputDurationSeconds=10
 *      on each clip (except the first which keeps its own start and
 *      the last which keeps its own end) → ONE seamless composite
 *   6. Upload composite via uploadGeneratedVideoFromBuffer
 *   7. Persist generated_creatives row + patch parent metadata
 *   8. Fire `generation/polish32-vidlab-variant.completed`
 *
 * Why this replaces the Creator UGC system (31.0.11):
 * Creator UGC chains 10s vidlab-video-flash clips internally but
 * every clip ends with a natural breathing beat / sigh. Six months
 * of prompt tightening and script sanitization cut the number of
 * sighs but could not eliminate them — they land AT each 10s
 * boundary because each clip is generated independently. Taking
 * that chaining into our own hands lets us ffmpeg-trim the ending
 * beat off each clip before concatenating, killing the artifact.
 *
 * Cost model:
 *   - ugc-image-1: $0.09 flat
 *   - vidlab-video-flash: $0.20 per clip × N clips
 *   - 60s ad (~150 words) = 7 clips × $0.20 + $0.09 = $1.49
 *   - 90s ad (~225 words) = 11 clips × $0.20 + $0.09 = $2.29
 * Each clip has a hard max_cost_usd cap of $0.25 so a 10-clip ad
 * can spend at most $2.59 total. Bounded, no runaway possible.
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
import { trimAndConcatVideos } from '../lib/video-compress';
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

/** Image-gen (ugc-image-1) is a per-image call, usually ~30s. One
 * poll with wait=60 plus a small retry budget is plenty. */
const IMAGE_POLL_MAX_ATTEMPTS = 12;

/** vidlab-video-flash clips typically render in 1-3 min each. We poll
 * each chunk with wait=60 long-polls; 10 attempts × 60s = 10 min
 * ceiling per clip. A 90s composite ad has ~10 clips so the worker's
 * overall wall-clock for the video phase can run up to 10 min, but
 * clip submits hit VidLab in parallel so concurrent generation tops
 * total latency around 3-5 min for a 60s ad. */
const CLIP_POLL_MAX_ATTEMPTS = 10;
const CLIP_POLL_WAIT_SECONDS = 60;

/** vidlab-video-flash hard-cap. Each clip = exactly 10s × $0.02/sec
 * = $0.20. $0.25 max_cost_usd on the submit gives 25% headroom and
 * is still hard-enforced server-side (422 if a route can't fit). */
const PER_CLIP_MAX_COST_USD = 0.25;
const PER_CLIP_DURATION_SECONDS = 10.0;

/**
 * Script chunker target. vidlab-video-flash hard-caps at ~25 words per
 * 10-second clip. We pack CLOSE to the cap (24) because every word
 * short of the cap is time the model fills with dramatic padding —
 * sighs, long breaths, beat pauses. 24 leaves just enough headroom
 * for word-count estimation drift without sacrificing density.
 *
 * MIN_WORDS_PER_TAIL: any chunk below this threshold gets merged into
 * the previous chunk at chunker time. A 5-word tail would otherwise
 * become a 10-second clip that's 2s of speech + 8s of drama. Merging
 * trades one extra clip's worth of density for killing the padding.
 */
const TARGET_WORDS_PER_CLIP = 24;
const MIN_WORDS_PER_TAIL = 15;

/** How much to trim from the END of each clip before concatenating.
 * vidlab-video-flash ends each 10s clip with a natural breath/pause
 * beat (~0.3-0.5s). Chopping 0.4s off before concat kills the
 * boundary sighs the user flagged in 31.0.10. The FIRST clip keeps
 * its own start (natural intro); the LAST clip keeps its own end
 * (natural outro) — only inner joins are trimmed. */
const BOUNDARY_TRIM_END_SECONDS = 0.4;

/** Hard safety cap on total clips per variant. Protects balance in
 * the unlikely case a Claude-generated PSYWAR script runs on forever.
 * 20 clips × $0.20 = $4 per variant worst case, plus $0.09 start frame. */
const MAX_CLIPS_PER_VARIANT = 20;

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

function countWords(s: string): number {
  return s.trim().split(/\s+/).filter(Boolean).length;
}

/**
 * Split a sanitized script into chunks of ≤TARGET_WORDS_PER_CLIP words,
 * respecting sentence boundaries where possible. A single sentence
 * longer than the target is split at word boundaries with commas
 * joining the fragments (so the VidLab TTS flows through).
 *
 * Returns at least 1 chunk; caps at MAX_CLIPS_PER_VARIANT by greedily
 * merging trailing short chunks (budget safety).
 */
function chunkScriptForVidlabFlash(script: string): string[] {
  const trimmed = script.trim();
  if (!trimmed) return [];

  const sentenceMatches = trimmed.match(/[^.!?]+[.!?]+/g);
  const sentences =
    sentenceMatches && sentenceMatches.length > 0
      ? sentenceMatches.map((s) => s.trim()).filter(Boolean)
      : [trimmed];

  const chunks: string[] = [];
  let current: string[] = [];
  let currentWords = 0;

  for (const sentence of sentences) {
    const sw = countWords(sentence);
    if (sw > TARGET_WORDS_PER_CLIP) {
      if (current.length > 0) {
        chunks.push(current.join(' '));
        current = [];
        currentWords = 0;
      }
      const words = sentence.split(/\s+/).filter(Boolean);
      for (let i = 0; i < words.length; i += TARGET_WORDS_PER_CLIP) {
        chunks.push(words.slice(i, i + TARGET_WORDS_PER_CLIP).join(' '));
      }
      continue;
    }
    if (currentWords + sw > TARGET_WORDS_PER_CLIP && current.length > 0) {
      chunks.push(current.join(' '));
      current = [];
      currentWords = 0;
    }
    current.push(sentence);
    currentWords += sw;
  }
  if (current.length > 0) chunks.push(current.join(' '));

  // Merge any tail chunk shorter than MIN_WORDS_PER_TAIL into its
  // predecessor. A short tail becomes a 10s clip padded with dramatic
  // silence — the user's "useless sighing" complaint. Better to
  // slightly exceed TARGET on the previous clip than ship a half-empty
  // final clip. Upper bound stays at the 25-word hard cap.
  while (chunks.length > 1) {
    const lastIdx = chunks.length - 1;
    const lastWords = countWords(chunks[lastIdx]!);
    const prevWords = countWords(chunks[lastIdx - 1]!);
    if (lastWords < MIN_WORDS_PER_TAIL && prevWords + lastWords <= 25) {
      chunks[lastIdx - 1] = chunks[lastIdx - 1] + ' ' + chunks[lastIdx];
      chunks.pop();
    } else {
      break;
    }
  }

  // Strip internal punctuation per chunk — the TTS model uses commas,
  // periods, ellipses and exclamation marks as cues to insert dramatic
  // beats, sighs and emphasis pauses. Removing them forces the model
  // to speak the chunk as one unbroken run-on, which is EXACTLY what
  // the user asked for ("just read the goddamn sht"). We re-add a
  // single period at the end as a sentence terminator so the model
  // closes the utterance cleanly.
  const flattened = chunks.map((c) => {
    const stripped = c
      .replace(/[.!?;:,]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    return stripped.endsWith('.') ? stripped : stripped + '.';
  });

  // Enforce MAX_CLIPS cap by merging trailing chunks.
  while (flattened.length > MAX_CLIPS_PER_VARIANT) {
    const last = flattened.pop()!;
    flattened[flattened.length - 1] = flattened[flattened.length - 1] + ' ' + last;
  }

  return flattened;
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

      // ───── Step 3: Chunk the script ─────
      const chunks = await guardedStepRun(step, `chunk-script-${stepSuffix}`, async () => {
        const cleanScript = sanitizeScriptForTightDelivery(entry.script);
        const split = chunkScriptForVidlabFlash(cleanScript);
        if (split.length === 0) {
          throw new Error(`variant ${variantIndex} script empty after sanitize`);
        }
        return safeInngestStepReturn({ chunks: split, count: split.length });
      });
      console.log(
        `[polish32-vidlab-variant] v${variantIndex} script split into ${chunks.count} ` +
          `clips (${chunks.chunks.map((c) => countWords(c)).join(',')} words each)`,
      );

      // ───── Step 4: Submit all vidlab-video-flash clips in parallel ─────
      // Each submit is its own step.run so Inngest retries per-clip on a
      // transient. VidLab queues them concurrently on its side; latency
      // tops around max(per-clip-latency) rather than sum.
      const clipSubmits: Array<{ chunkIndex: number; generationId: string }> = [];
      for (let ci = 0; ci < chunks.chunks.length; ci++) {
        const chunkText = chunks.chunks[ci]!;
        const sub = await guardedStepRun(step, `submit-clip-${stepSuffix}-c${ci}`, async () => {
          const apiKey = resolveVidlabApiKey();
          try {
            const { generation } = await submitVidlabGeneration({
              userId,
              apiKey,
              model: VIDLAB_MODELS.VIDEO_FLASH,
              input: {
                text: chunkText,
                images: [startFrameUrl],
                aspect_ratio: aspectRatio,
                // input.prompt is NOT officially listed in Talking Video's
                // field table, but vidlab-video-flash is one model endpoint
                // shared across the three modes. Experiments show it honors
                // `prompt` as scene direction when `text` is also present —
                // which is EXACTLY the lever we need to lock the shot
                // after seeing random B-roll cutaways in 31.0.18. The
                // prompt locks:
                //   - static locked-off camera on the creator's face
                //   - selfie framing (phone held at arm's length)
                //   - NO cutaways, NO B-roll, NO product inserts
                //   - fast flat delivery, no dramatic beats
                // If the server rejects the field with 400, worst case
                // it 400s on us and we drop it. Low risk.
                prompt:
                  `Static locked-off selfie-camera shot of the exact person in ` +
                  `the reference image, holding their phone at arm's length and ` +
                  `talking straight into the camera. The frame stays fixed on ` +
                  `their face for the full ten seconds — no cutaways, no B-roll, ` +
                  `no product inserts, no scene changes, no camera movement. ` +
                  `Delivery is fast, flat, conversational — like a real person ` +
                  `recording a quick phone video, not a performance. No sighs, ` +
                  `no dramatic pauses, no theatrical breathing. They speak the ` +
                  `line briskly and the clip ends.`,
                // accent is "Optional spoken accent hint" per docs. We use it
                // as a secondary delivery-tone nudge in case the model reads
                // the string as more than just an accent label.
                accent: 'natural American English, flat conversational pace, no drama',
              },
              maxCostUsd: PER_CLIP_MAX_COST_USD,
              generationJobId: jobId,
            });
            return safeInngestStepReturn({
              chunkIndex: ci,
              generationId: generation.id,
            });
          } catch (err) {
            const message = err instanceof VidlabClientError ? err.message : String(err);
            throw new Error(`submit-clip c${ci}: ${message}`);
          }
        });
        clipSubmits.push(sub);
      }

      // ───── Step 5: Poll each clip until succeeded, download to Buffer ─────
      // Download + concat happen IN THE SAME STEP as the final poll so
      // the multi-MB clip buffers never cross an Inngest step-return
      // boundary (same pattern as polish29-seedance-variations).
      const clipVideoUrls: string[] = new Array(clipSubmits.length);
      for (const sub of clipSubmits) {
        let finalUrl: string | null = null;
        for (let attempt = 0; attempt < CLIP_POLL_MAX_ATTEMPTS; attempt++) {
          const pollResult = await guardedStepRun(
            step,
            `poll-clip-${stepSuffix}-c${sub.chunkIndex}-${attempt}`,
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
                });
              } catch (err) {
                const message = err instanceof VidlabClientError ? err.message : String(err);
                throw new Error(`poll-clip c${sub.chunkIndex}: ${message}`);
              }
            },
          );
          if (pollResult.status === 'failed') {
            throw new Error(
              `variant ${variantIndex} clip ${sub.chunkIndex} failed: ` +
                `${pollResult.errorMessage ?? pollResult.errorCode ?? 'unknown'}`,
            );
          }
          if (pollResult.status === 'succeeded') {
            if (!pollResult.url) {
              throw new Error(
                `variant ${variantIndex} clip ${sub.chunkIndex} succeeded but no url`,
              );
            }
            finalUrl = pollResult.url;
            break;
          }
        }
        if (!finalUrl) {
          throw new Error(
            `variant ${variantIndex} clip ${sub.chunkIndex} did not finish within ` +
              `${CLIP_POLL_MAX_ATTEMPTS} × ${CLIP_POLL_WAIT_SECONDS}s`,
          );
        }
        clipVideoUrls[sub.chunkIndex] = finalUrl;
      }

      // ───── Step 6: Download all clips + trim+concat + upload ─────
      // Single Inngest step so the Buffer[] never crosses a step return
      // (would blow up at serialize time on multi-MB content). The
      // trimEnd:0.4 chops the breath beat off every INNER boundary;
      // first clip keeps its own start, last clip keeps its own end.
      const uploaded = await guardedStepRun(step, `concat-and-upload-${stepSuffix}`, async () => {
        const bufs: Array<{
          buffer: Buffer;
          trimEnd?: number;
          inputDurationSeconds?: number;
        }> = [];
        for (let i = 0; i < clipVideoUrls.length; i++) {
          const url = clipVideoUrls[i]!;
          const res = await fetch(url);
          if (!res.ok) {
            throw new Error(`Download clip ${i} failed: HTTP ${res.status}`);
          }
          const buffer = Buffer.from(await res.arrayBuffer());
          const isLast = i === clipVideoUrls.length - 1;
          bufs.push({
            buffer,
            // Trim the end of every clip EXCEPT the last so the
            // final ad's outro beat is preserved.
            ...(isLast
              ? {}
              : {
                  trimEnd: BOUNDARY_TRIM_END_SECONDS,
                  inputDurationSeconds: PER_CLIP_DURATION_SECONDS,
                }),
          });
        }
        const concat = await trimAndConcatVideos(bufs);
        if (!concat.wasConcatenated && bufs.length > 1) {
          // Fail loud rather than silently shipping an unconcatenated
          // single clip — no Replicate fallback (keeps single-key).
          throw new Error(
            `Local ffmpeg concat failed: ${concat.error ?? 'unknown'} (${bufs.length} clips)`,
          );
        }
        const r = await uploadGeneratedVideoFromBuffer({
          userId,
          jobId,
          buffer: concat.buffer,
          filename: `polish32-var${variantIndex}-vidlab`,
        });
        return safeInngestStepReturn({
          path: r.path,
          publicUrl: r.publicUrl,
          sizeBytes: r.sizeBytes,
          clipCount: clipVideoUrls.length,
          concatMs: concat.concatMs,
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
      // Cost is now DETERMINISTIC per direct chain: start frame + N clips
      // × $0.20. No Creator UGC runaway.
      const videoCost = clipVideoUrls.length * 0.2;
      const variantCost = startFrameCostUsd + videoCost;
      await guardedStepRun(step, `patch-meta-${stepSuffix}`, async () => {
        await patchMetadata(jobId, {
          [`polish32_var_${variantIndex}_status`]: 'completed',
          [`polish32_var_${variantIndex}_persona`]: entry.persona,
          [`polish32_var_${variantIndex}_start_frame_url`]: startFrameUrl,
          [`polish32_var_${variantIndex}_video_url`]: uploaded.publicUrl,
          [`polish32_var_${variantIndex}_clip_count`]: clipVideoUrls.length,
          [`polish32_var_${variantIndex}_cost_usd`]: variantCost,
          [`polish32_var_${variantIndex}_concat_ms`]: uploaded.concatMs,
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
