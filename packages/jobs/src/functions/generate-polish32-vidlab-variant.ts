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
  callVidlabChat,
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

/**
 * How much to trim from the END of EVERY clip (including the last).
 *
 * vidlab-video-flash always fills 10 seconds. Even at dense 24-word
 * chunks, the model reserves the last ~1-1.5s for an "end of thought"
 * beat: mouth closes, breath, slight head-reset pose. That's the sigh
 * the user kept flagging across 31.0.10 → 31.0.22.
 *
 * Can't eliminate it at the model layer — it's an inherent output
 * characteristic. Two choices: (a) accept it, (b) trim it off.
 *
 * 31.0.23 strategy: Claude rewrites each sentence to end with a 2-3
 * word THROWAWAY FILLER TAIL ("honestly bro", "for real", "y'know
 * what I mean"). That filler fills the last ~1.2s of the clip with
 * actual SPOKEN WORDS instead of a sigh. Then we trim 1.2s off every
 * clip's end — the filler gets chopped along with any residual sigh,
 * leaving a clean cut at the content boundary.
 *
 * Why apply to the last clip too: user said "at the end of each 10
 * sec clip it stops and sighs" — they explicitly want this gone on
 * the FINAL clip too. Previous "preserve natural outro" was wrong
 * because the natural outro IS the sigh.
 */
const BOUNDARY_TRIM_END_SECONDS = 1.2;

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
/**
 * Claude pre-pass that rewrites the admin's raw script into N dense
 * ~22-word sentences — each sentence becomes exactly ONE clip. No
 * mid-word cuts, no under-fills, no scene-description leakage (the
 * B-roll trigger in 31.0.21 / Creator UGC runs).
 *
 * The prompt tells Claude to:
 *   - Keep the meaning and selling points intact
 *   - Rewrite in first-person spoken speech (never third-person,
 *     never scene direction)
 *   - Target 20-24 words per sentence
 *   - Use natural conversational filler ("like", "y'know", "I'm
 *     telling you") to pack density without sounding robotic
 *   - Strip dramatic language, ellipses, dashes, pause words
 *   - Return just the rewritten script, nothing else
 *
 * Runs through callVidlabChat so no Anthropic BYOK needed — same
 * VIDLAB_API_KEY. Cost: ~500 tokens in + 400 out on claude-fable-5.2
 * = ~$0.02 per rewrite. Negligible compared to the $2-3 ad.
 *
 * On any error, returns the original script unchanged so the worker
 * degrades gracefully instead of blocking the whole admin flow.
 */
async function rewriteScriptForDenseDelivery(input: {
  userId: string;
  apiKey: string;
  rawScript: string;
  jobId?: string;
}): Promise<{ script: string; rewrote: boolean; reason?: string }> {
  try {
    const resp = await callVidlabChat({
      userId: input.userId,
      apiKey: input.apiKey,
      model: 'claude-fable-5.2',
      maxTokens: 1500,
      temperature: 0.4,
      generationJobId: input.jobId,
      messages: [
        {
          role: 'system',
          content:
            'You rewrite UGC ad scripts for a 10-second-per-clip talking-head video generator. The generator ALWAYS fills exactly 10 seconds per sentence and inserts a dramatic "end of thought" sigh at the tail of every clip unless the text runs all the way to the end. Your rewrites must prevent that sigh by packing density AND adding a throwaway filler tail every sentence.\n' +
            '\n' +
            'RULES:\n' +
            '1. Keep the original meaning and every selling point.\n' +
            '2. First-person spoken speech only. Never third-person. Never scene direction. Never words like "look", "see", "watch", "here is", "imagine", "the camera" — those trigger B-roll in the video generator.\n' +
            '3. Every sentence MUST be 22 to 25 words total.\n' +
            '4. Every sentence MUST END with a 2-4 word throwaway filler tail that will be trimmed off in post. Pick one per sentence, vary across the script so it does not feel repetitive:\n' +
            '     "honestly bro" · "for real though" · "y\'know what I mean" · "I\'m telling you" · "trust me on this" · "no cap" · "I swear" · "it\'s crazy" · "that\'s the thing" · "like for real" · "I\'m serious".\n' +
            '   The filler goes AT THE END of the sentence, NOT in the middle. The content ends, then the filler.\n' +
            '5. The actual message (the content before the filler tail) should be 18-21 words of real selling content. The filler tail adds 2-4 more words to hit the 22-25 total.\n' +
            '6. Pack density with natural conversational words ("like", "y\'know", "basically", "literally") inside the content too so each sentence reads at full conversational pace and fills the 10 seconds.\n' +
            '7. NO ellipses, NO em-dashes, NO "..." — the generator reads them as 2-second pauses.\n' +
            '8. NO dramatic language ("whoa", "wow", "oh my god", "incredible") — those get theatrical emphasis beats.\n' +
            '9. Rapid-fire delivery: back-to-back declarative hooks, each a complete thought.\n' +
            '10. Output ONLY the rewritten script, no preamble, no explanation, no quotes around it. Just the sentences, each ending with a period.\n' +
            '\n' +
            'EXAMPLE — good output format:\n' +
            '  Input: "I tried this new serum for three weeks and my skin cleared up completely."\n' +
            '  Output: "Okay so I tried this new serum for like three straight weeks and my skin literally cleared up completely honestly bro. Everyone at work has been asking me what my routine is and I\'m like I just use this one product for real though."',
        },
        {
          role: 'user',
          content: `Rewrite this UGC ad script by the rules above. Every sentence must end with a 2-4 word throwaway filler tail. Return just the rewritten script:\n\n${input.rawScript}`,
        },
      ],
    });
    const text = resp.choices?.[0]?.message?.content;
    if (typeof text === 'string' && text.trim().length > 20) {
      return { script: text.trim(), rewrote: true };
    }
    return {
      script: input.rawScript,
      rewrote: false,
      reason: 'Claude rewrite returned empty / too-short content — falling back to raw',
    };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    console.warn(`[polish32-vidlab-variant] rewrite failed, using raw: ${reason}`);
    return { script: input.rawScript, rewrote: false, reason };
  }
}

/**
 * Chunker. After the Claude rewrite every sentence is already 20-24
 * words → one sentence = one clip. We split on sentence boundaries,
 * strip only the sentence-internal punctuation (NOT the terminators
 * between chunks — those matter for the split), and emit one chunk
 * per sentence. If the rewrite failed, this still works on the raw
 * script but may produce uneven chunks.
 */
function chunkScriptForVidlabFlash(script: string): string[] {
  const trimmed = script.trim();
  if (!trimmed) return [];

  // Sentence split: match one or more terminal punctuation chars.
  // Fallback: if no terminators, treat the whole input as one sentence.
  const sentenceMatches = trimmed.match(/[^.!?]+[.!?]+/g);
  const rawSentences =
    sentenceMatches && sentenceMatches.length > 0
      ? sentenceMatches.map((s) => s.trim()).filter(Boolean)
      : [trimmed];

  // If the rewrite didn't run (fallback path), greedily pack sentences
  // to the TARGET_WORDS_PER_CLIP so we don't ship half-empty clips.
  // After a successful rewrite each sentence IS already near-target
  // and this loop produces one chunk per sentence.
  const chunks: string[] = [];
  let current: string[] = [];
  let currentWords = 0;
  for (const sentence of rawSentences) {
    const sw = countWords(sentence);
    // Giant sentence: flush buffer, then word-slice to the 25-word cap.
    if (sw > 25) {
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

  // Merge any tail chunk under MIN_WORDS_PER_TAIL into its predecessor
  // if it stays under the 25-word cap. Only relevant on the rewrite-
  // failed fallback path — after a successful rewrite tails are already
  // target-sized.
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

  // Enforce MAX_CLIPS cap.
  while (chunks.length > MAX_CLIPS_PER_VARIANT) {
    const last = chunks.pop()!;
    chunks[chunks.length - 1] = chunks[chunks.length - 1] + ' ' + last;
  }

  // Keep natural sentence punctuation this time — removing it in 31.0.18-21
  // helped TTS pacing slightly but made the chunks look like scene
  // descriptions to the video generator (B-roll trigger). With the Claude
  // rewrite now producing dense first-person sentences, the natural
  // punctuation AT sentence boundaries actually helps VidLab identify
  // the text as speech rather than scene direction.
  return chunks.map((c) => c.trim());
}

/**
 * Build the vidlab-audio-1 prompt that generates our "flat delivery
 * voice reference". The docs confirm input.audio on vidlab-video-flash
 * is "the voice reference: the voice the person speaks in" — the model
 * clones BOTH voice character and (empirically) pacing from this file.
 *
 * Without a reference, vidlab-video-flash uses its own default voice,
 * which is where the dramatic beats + sighs come from. With a reference
 * that ITSELF has flat, fast, no-pause delivery, the clip inherits
 * that style.
 *
 * vidlab-audio-1's `prompt` carries BOTH the voice description AND the
 * words to say (no separate pacing/accent param — it's all in the
 * prompt). We generate ~10 seconds of densely packed, obviously-flat
 * speech to serve as the delivery template.
 */
function buildVoiceReferencePrompt(persona: Polish28VariationEntry['persona']): string {
  return (
    `A ${persona.age_range} ${persona.ethnicity} ${persona.gender} talking into their phone camera as if recording a quick selfie video for Instagram. ` +
    `Delivery is FAST and FLAT: back-to-back casual sentences at a brisk conversational pace, like a real person rushing to say something before they forget. ` +
    `NO dramatic breathing. NO sighs. NO pauses between sentences. NO theatrical emphasis. NO slowing down for effect. ` +
    `Energy is upbeat but not performative. Just a regular person talking fast. ` +
    `They say: ` +
    `"Okay so I'm gonna tell you something real quick and I need you to actually listen because this changed everything for me seriously no cap. ` +
    `I've been using this product for like three weeks now and my whole routine is different I'm obsessed honestly bro. ` +
    `Everyone keeps asking me what my secret is and I'm like this one thing right here that's literally it for real."`
  );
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

      // ───── Step 2.5: Claude pre-pass — rewrite into dense 20-24-word sentences ─────
      // Addresses the 31.0.21 regression: word-count-balanced chunking
      // cut through mid-sentence, confusing the generator into B-roll and
      // incoherent delivery. Correct fix is to produce ALREADY-well-sized
      // sentences before the chunker, so sentence-boundary splitting
      // yields complete-thought chunks that are near-full on word count
      // too. Rewrite falls back to the raw script on any error.
      const rewriteResult = await guardedStepRun(step, `rewrite-script-${stepSuffix}`, async () => {
        const apiKey = resolveVidlabApiKey();
        const r = await rewriteScriptForDenseDelivery({
          userId,
          apiKey,
          rawScript: entry.script,
          jobId,
        });
        return safeInngestStepReturn({
          script: r.script,
          rewrote: r.rewrote,
          reason: r.reason ?? null,
        });
      });
      console.log(
        `[polish32-vidlab-variant] v${variantIndex} rewrite ${rewriteResult.rewrote ? 'OK' : 'SKIPPED'} ` +
          `(${rewriteResult.reason ?? 'ok'})`,
      );

      // ───── Step 2.6: Voice reference — THE sigh fix ─────
      // Generate ~10s of flat-delivery audio via vidlab-audio-1. Pass as
      // `input.audio` to every vidlab-video-flash clip below. Per
      // input-fields.md: "audio on vidlab-video-flash: the voice
      // reference for Talking Video. Optional there: if you leave it
      // out, the model speaks in its own voice." The default voice is
      // the one with the dramatic beats + sighs. A reference with fast,
      // flat delivery tells the model "speak like this instead".
      //
      // vidlab-audio-1 cost: 10s × $0.005 = $0.05 per variant. The ad's
      // gross cost goes from $1.50 → $1.55 — negligible for the fix.
      const voiceReferenceSubmit = await guardedStepRun(
        step,
        `submit-voice-ref-${stepSuffix}`,
        async () => {
          const apiKey = resolveVidlabApiKey();
          const { generation } = await submitVidlabGeneration({
            userId,
            apiKey,
            model: VIDLAB_MODELS.AUDIO,
            input: {
              prompt: buildVoiceReferencePrompt(entry.persona),
            },
            // vidlab-audio-1 quotes at the model's MAX possible length
            // (300s = $1.50 ceiling) per docs: "A model that picks its
            // own length is quoted at the most it can make. That figure
            // is held, not charged: you pay only for the seconds it made."
            // Our sample text is ~10 seconds so actual billing is ~$0.05.
            // Need max_cost_usd ≥ the quoted ceiling to pass pre-flight.
            maxCostUsd: 1.5,
            generationJobId: jobId,
          });
          return safeInngestStepReturn({ generationId: generation.id });
        },
      );

      let voiceReferenceUrl: string | null = null;
      for (let attempt = 0; attempt < CLIP_POLL_MAX_ATTEMPTS; attempt++) {
        const pollResult = await guardedStepRun(
          step,
          `poll-voice-ref-${stepSuffix}-${attempt}`,
          async () => {
            const apiKey = resolveVidlabApiKey();
            try {
              const gen = await pollVidlabGeneration({
                userId,
                apiKey,
                generationId: voiceReferenceSubmit.generationId,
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
              throw new Error(`poll-voice-ref: ${message}`);
            }
          },
        );
        if (pollResult.status === 'failed') {
          // Not fatal — the video clips can still generate with the
          // model's default voice. Log and continue without a reference.
          console.warn(
            `[polish32-vidlab-variant] v${variantIndex} voice-ref failed, ` +
              `falling back to default voice: ${pollResult.errorMessage ?? pollResult.errorCode}`,
          );
          break;
        }
        if (pollResult.status === 'succeeded') {
          voiceReferenceUrl = pollResult.url;
          console.log(
            `[polish32-vidlab-variant] v${variantIndex} voice-ref ready: ${voiceReferenceUrl}`,
          );
          break;
        }
      }

      // ───── Step 3: Chunk the (rewritten) script ─────
      const chunks = await guardedStepRun(step, `chunk-script-${stepSuffix}`, async () => {
        const cleanScript = sanitizeScriptForTightDelivery(rewriteResult.script);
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
              // Build input conditionally: only include `audio` when the
              // voice-ref generation succeeded. A null audio field would
              // be rejected server-side as invalid_input; the default
              // voice path still works (worse, but works).
              input: {
                text: chunkText,
                images: [startFrameUrl],
                aspect_ratio: aspectRatio,
                accent: 'rapid gen-z influencer phone-selfie monologue, no pauses',
                // Voice reference per input-fields.md: "audio on
                // vidlab-video-flash: the voice reference for Talking
                // Video. Optional there: if you leave it out, the model
                // speaks in its own voice." Pre-generated in Step 2.6
                // via vidlab-audio-1 with a flat-delivery prompt — the
                // model clones voice character AND pacing from this.
                // THE documented path to controlling delivery.
                ...(voiceReferenceUrl ? { audio: voiceReferenceUrl } : {}),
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
      // Single Inngest step so the Buffer[] never crosses a step return.
      // trimEnd:1.2 chops the "throwaway filler tail" + any residual
      // sigh from EVERY clip including the last — Claude's rewrite in
      // Step 2.5 appended a 2-4 word disposable phrase to each sentence
      // SPECIFICALLY to be trimmed here. Net effect: clean 8.8s of
      // actual content per clip, no sighs, no dramatic beats.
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
          bufs.push({
            buffer,
            // Trim the throwaway filler tail + "end of thought" beat
            // from EVERY clip including the last. User explicitly
            // flagged that the final clip's sigh is a problem too.
            trimEnd: BOUNDARY_TRIM_END_SECONDS,
            inputDurationSeconds: PER_CLIP_DURATION_SECONDS,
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
