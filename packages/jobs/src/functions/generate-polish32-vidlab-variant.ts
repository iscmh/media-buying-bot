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
import {
  submitVidlabGeneration,
  pollVidlabGeneration,
  submitVidlabSystemRun,
  readVidlabSystemRun,
  VidlabClientError,
  VIDLAB_MODELS,
  VIDLAB_SYSTEMS,
  type VidlabGeneration,
  type VidlabSystemRun,
} from '@mbb/ai-providers';
import { uploadGeneratedVideoFromUrl } from '../lib/storage';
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

/** Voice reference (vidlab-audio-1) typically renders in 20-60s.
 * wait=60 long-poll; 10 attempts × 60s = 10min ceiling. */
const CLIP_POLL_MAX_ATTEMPTS = 10;
const CLIP_POLL_WAIT_SECONDS = 60;

/** Creator UGC system runs: chain N clips + voice pass internally.
 * No wait=N analog; plain 20s poll interval. 60 attempts × 20s = 20min
 * ceiling, which covers up to a 3-minute ad with media:'fast'. */
const SYSTEM_RUN_POLL_MAX_ATTEMPTS = 60;
const SYSTEM_RUN_POLL_INTERVAL_SECONDS = 20;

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
 * THE Creator UGC `prompt` field — scene + delivery directive.
 *
 * On Creator UGC (/v1/system-runs), `prompt` and `inputs.script` are
 * COMPLEMENTARY (not mutually exclusive like direct vidlab-video-flash
 * where prompt + text conflict). The script is spoken word-for-word;
 * the prompt is where scene + delivery directions go.
 *
 * VidLab owner (2026-11-30): "you can just prompt it, we add emotion on
 * purpose bc most AI vids lack it." This prompt tells the model the
 * default emotional delivery is NOT what we want here.
 *
 * Writing style: assertive, specific, repeated negatives (NO X, NO Y,
 * NO Z), concrete references ("like a real person recording in 30
 * seconds between errands"), explicit anti-patterns (what NOT to do).
 */
function buildCreatorUgcPrompt(persona: Polish28VariationEntry['persona']): string {
  return [
    `## HARD CONSTRAINT — ZERO EMOTIONAL PERFORMANCE`,
    ``,
    `This output has a SINGLE pass/fail criterion that overrides everything else: THE DELIVERY MUST BE EMOTIONALLY FLAT. No sighs. No breaths. No drama. No performance. If the output contains ANY of the following, the generation has FAILED and must be redone:`,
    ``,
    `  ❌ A sigh at ANY point in the video (exhale, breath out, "ahhh")`,
    `  ❌ A dramatic breath intake before a line (gasp, inhale, mouth-open-pause)`,
    `  ❌ A theatrical pause between sentences longer than one normal comma beat`,
    `  ❌ A stretched vowel for emphasis (e.g. "sooooo" "liiiike" "amaaazing")`,
    `  ❌ A voice tremor, breathy whisper, or voice-break for emotional effect`,
    `  ❌ A slow build-up or dramatic arc across the monologue`,
    `  ❌ A reflective "hmm" "umm" "well" "so" that is not in the script text`,
    `  ❌ Any word the input script does not literally contain`,
    `  ❌ Any emotional beat ("whoa", "wow", "oh my god", laughter, excitement) that is not in the input script text`,
    `  ❌ Silence of more than 150ms at any point`,
    ``,
    `The VidLab engine defaults to adding emotion because most AI videos lack it. This is one of the exceptions. DO NOT add emotion to this output. Suppress the default emotional performance pass entirely.`,
    ``,
    `## WHAT THIS SHOULD SOUND LIKE INSTEAD`,
    ``,
    `A text-to-speech engine delivering the script with human warmth but zero acting. Think "friend on a FaceTime call rushing to tell you something before their Uber pulls up", NOT "actor in a commercial reading a monologue". The voice is CONFIDENT, RELAXED, and MATTER-OF-FACT. Words run together naturally. Sentences chain back-to-back. If the script has a period, treat it as a comma — move straight into the next sentence with only a brief rhythmic beat, never a dramatic stop.`,
    ``,
    `Reference models: a news anchor speed-reading a teleprompter, a podcast host doing a sponsor read at 1.25× speed, someone leaving a quick voice memo for a friend. NOT: TED Talk, award-acceptance speech, movie monologue, commercial voiceover.`,
    ``,
    `## WORD-FOR-WORD SCRIPT COMPLIANCE`,
    ``,
    `The script in inputs.script is the EXACT and ONLY source of what the person says. Say every word in it. Do NOT add any word that is not in it. In particular:`,
    ``,
    `  ❌ No "so..." or "okay..." openers unless in the script`,
    `  ❌ No "y'know?" or "right?" endings unless in the script`,
    `  ❌ No laughter, no emotional reactions, no vocal fillers`,
    `  ❌ No "but yeah" or "anyways" transitions`,
    ``,
    `## VISUAL`,
    ``,
    `Static locked-off selfie-camera shot of the EXACT person in the reference image, holding their phone at arm's length. Frame stays fixed on their face for the entire video — no zooms, no pushes, no camera movement. NO cutaways to B-roll. NO product inserts. NO scene changes. NO text overlays. Clean invisible transitions between internal takes — no fades, no cuts to black, no stylized edits. Natural amateur-camera look: shot on a phone, slightly imperfect framing, real room lighting. Just the person talking into the camera for the entire duration.`,
    ``,
    `## PERSONA`,
    ``,
    `${persona.age_range} ${persona.ethnicity} ${persona.gender}, ${persona.look}.`,
    ``,
    `## FINAL REMINDER`,
    ``,
    `DO. NOT. ADD. SIGHS. DO. NOT. ADD. BREATHS. DO. NOT. ADD. DRAMATIC. PAUSES. The script will speak itself through this person's voice, flat and continuous, from first word to last word, with no added performance. Default emotional-delivery pass is OFF for this one.`,
  ].join('\n');
}

/**
 * Creator UGC `inputs.brief` — second channel for reinforcing the
 * delivery instructions. Both prompt and brief are read by the model;
 * repetition across both increases the chance the directive sticks.
 * Kept concise so it doesn't dilute the main prompt.
 */
function buildCreatorUgcBrief(): string {
  return [
    `ZERO EMOTIONAL PERFORMANCE. Flat delivery only. NO SIGHS, NO BREATHS, NO DRAMATIC PAUSES at any point in the video.`,
    `The default emotional-delivery pass is OFF. Do not add emotion, breaths, exhales, gasps, laughter, or theatrical beats.`,
    `Speaker is a regular person on their phone — fast, confident, continuous. Not an actor. Not performing. Not building drama.`,
    `Script verbatim. Chain sentences back to back with only a comma-length beat between them, never a pause.`,
    `Think news anchor speed-read or podcast sponsor-ad at 1.25× — flat, warm, rushed. Not TED Talk, not commercial.`,
    `Static locked selfie camera on the creator's face for the ENTIRE video. No B-roll. No scene changes. No zooms.`,
    `A single audible sigh, dramatic breath, or 1+ second pause = failed output.`,
  ].join(' ');
}

/** Extract the finished mp4 URL from a succeeded Creator UGC system run. */
function pickSystemRunOutputUrl(run: VidlabSystemRun): string | null {
  const first = run.output?.videos?.[0]?.url;
  return first ?? null;
}

function buildVoiceReferencePrompt(persona: Polish28VariationEntry['persona']): string {
  return (
    `HARD CONSTRAINT: Zero emotional performance. The voice is flat, continuous, and conversational — like a text-to-speech reading at normal speed with slight human warmth. No sighs, no breaths, no dramatic pauses, no theatrical emphasis. Suppress the default emotion pass entirely.\n\n` +
    `A ${persona.age_range} ${persona.ethnicity} ${persona.gender} talking into their phone camera — think podcast sponsor read at 1.25× speed, or a news anchor speed-reading a teleprompter. Words run together. Sentences chain back-to-back with only a brief comma-length beat between them. Never a long pause. Never a sigh. Never a gasp for breath. Never an emotional beat.\n\n` +
    `Say this script continuously from first word to last, with absolute minimum silence between words and sentences:\n\n` +
    `"Okay so I'm gonna tell you something real quick and I need you to actually listen because this changed everything for me seriously no cap. I've been using this product for like three weeks now and my whole routine is different I'm obsessed honestly bro. Everyone keeps asking me what my secret is and I'm like this one thing right here that's literally it for real."\n\n` +
    `If the output has an audible sigh, breath intake, or silence longer than 150ms at any point, it has failed the brief.`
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

      // ───── Step 2.6: Voice reference — pre-generate flat-delivery audio ─────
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

      // ───── Step 3: Submit Creator UGC system run ─────
      // Pivoted BACK to Creator UGC in 31.0.26 after user feedback: "too
      // many obvious cuts" with the direct-chain + ffmpeg concat (31.0.12).
      // VidLab owner confirmed: "you can just prompt it, we add emotion
      // on purpose bc most AI vids lack it." So the sighs are a *feature*
      // of the default voice, suppressible through actual directed
      // prompting.
      //
      // Creator UGC advantages over direct chain:
      //   - ONE seamless output; no visible concat cuts
      //   - VidLab handles clip chaining internally
      //   - `prompt` field carries scene/delivery direction (NOT mutually
      //     exclusive with `inputs.script` the way `prompt` and `text` are
      //     on direct vidlab-video-flash)
      //   - `inputs.brief` is a second reinforcement channel
      //   - `inputs.audio` accepts our vidlab-audio-1 voice reference
      //   - media:'fast' pins to vidlab-video-flash internally ($0.02/sec)
      //
      // Risks:
      //   - System runs have NO API-side cost cap (SKILL.md line 163).
      //     Mitigation: the admin raw-ugc action does a balance pre-check
      //     ($2 min). We rely on media:'fast' + the prompt controlling
      //     spoken length to keep cost at ~$1.20-$2 for a 30-90s ad.
      //   - needs_approval on quote checkpoint. Mitigation: pipeline mode
      //     skips most but if we hit one, fail hard and surface the
      //     https://vidlab.ai/runs/{id} link (Polish-31.0.5 playbook —
      //     NEVER auto-approve, that's how we burned $8.27).
      const systemRun = await guardedStepRun(step, `submit-creator-ugc-${stepSuffix}`, async () => {
        const apiKey = resolveVidlabApiKey();
        const promptText = buildCreatorUgcPrompt(entry.persona);
        const briefText = buildCreatorUgcBrief();
        const run = await submitVidlabSystemRun({
          userId,
          apiKey,
          system: VIDLAB_SYSTEMS.CREATOR_UGC,
          prompt: promptText,
          mode: 'pipeline',
          // media: 'fast' pins to vidlab-video-flash ($0.02/sec) —
          // without it, Creator UGC defaults to balanced/quality and
          // routes to Veo 3.1 or VidLab 2 at $0.20-0.22/sec. That's
          // how the first run burned $18.21.
          media: 'fast',
          checkpoints: 'none',
          inputs: {
            script: entry.script,
            images: [startFrameUrl],
            aspect_ratio: aspectRatio,
            brief: briefText,
            // vidlab-audio-1 voice reference — per input-fields.md,
            // the `audio` input on Creator UGC runs is the voice
            // reference the TTS clones (character + pacing). Omit if
            // voice-ref generation failed.
            ...(voiceReferenceUrl ? { audio: voiceReferenceUrl } : {}),
          },
        });
        return safeInngestStepReturn({ runId: run.id });
      });
      console.log(
        `[polish32-vidlab-variant] v${variantIndex} Creator UGC run id=${systemRun.runId}`,
      );

      // ───── Step 4: Poll Creator UGC run until terminal ─────
      // No wait=60 on /v1/system-runs — plain polls every 20s. 20min
      // ceiling covers up to a 3-minute ad comfortably.
      let finalVideoUrl: string | null = null;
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
                runId: systemRun.runId,
              });
              return safeInngestStepReturn({
                status: run.status,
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

        if (pollResult.status === 'failed' || pollResult.status === 'cancelled') {
          throw new Error(
            `variant ${variantIndex} Creator UGC ${pollResult.status}: ` +
              `${pollResult.errorMessage ?? pollResult.errorCode ?? 'unknown'}`,
          );
        }
        // insufficient_credit — surface actionable message, no auto-approve
        if (pollResult.status === 'needs_input' && pollResult.errorCode) {
          throw new Error(
            `variant ${variantIndex} Creator UGC paused on ${pollResult.errorCode}: ` +
              `${pollResult.errorMessage ?? 'unknown'}.` +
              (pollResult.errorCode === 'insufficient_credit'
                ? ' Add credit at https://vidlab.ai/credits.'
                : ''),
          );
        }
        if (pollResult.status === 'needs_approval') {
          // DO NOT AUTO-APPROVE (Polish-31.0.5 revert — auto-approve
          // burned $8.27). Surface the VidLab UI link so the operator
          // approves the quote manually.
          throw new Error(
            `variant ${variantIndex} Creator UGC paused at a quote checkpoint ` +
              `(run ${systemRun.runId}). Open https://vidlab.ai/runs/${systemRun.runId} ` +
              `to review and approve manually. Auto-approve stays disabled.`,
          );
        }
        if (pollResult.status === 'succeeded') {
          if (!pollResult.videoUrl) {
            throw new Error(`variant ${variantIndex} Creator UGC succeeded but no video URL`);
          }
          finalVideoUrl = pollResult.videoUrl;
          break;
        }
        // queued | running — wait and retry
        await step.sleep(
          `poll-wait-creator-ugc-${stepSuffix}-${attempt}`,
          `${SYSTEM_RUN_POLL_INTERVAL_SECONDS}s`,
        );
      }
      if (!finalVideoUrl) {
        throw new Error(
          `variant ${variantIndex} Creator UGC timed out after ` +
            `${SYSTEM_RUN_POLL_MAX_ATTEMPTS} × ${SYSTEM_RUN_POLL_INTERVAL_SECONDS}s`,
        );
      }

      // ───── Step 5: Download + upload to Supabase ─────
      // Creator UGC returns ONE finished mp4 at a 6h-TTL signed URL. Mirror
      // to our own storage so the creative's fileUrl survives past 6h.
      const uploaded = await guardedStepRun(step, `upload-final-${stepSuffix}`, async () => {
        const r = await uploadGeneratedVideoFromUrl({
          userId,
          jobId,
          remoteUrl: finalVideoUrl!,
          filename: `polish32-var${variantIndex}-creator-ugc`,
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
      // Creator UGC does NOT return a final price in the response. The
      // actual billed cost shows in the VidLab dashboard. Here we log
      // ESTIMATE = start frame + voice ref + (media:fast ~ $0.02/sec
      // speech-length). The speech-length isn't known server-side so
      // we use a conservative placeholder; replace with a real pull
      // from VidLab's accounting if they expose it later.
      const CREATOR_UGC_ESTIMATE_USD = 1.5;
      const VOICE_REF_ESTIMATE_USD = voiceReferenceUrl ? 0.05 : 0;
      const variantCost = startFrameCostUsd + VOICE_REF_ESTIMATE_USD + CREATOR_UGC_ESTIMATE_USD;
      await guardedStepRun(step, `patch-meta-${stepSuffix}`, async () => {
        await patchMetadata(jobId, {
          [`polish32_var_${variantIndex}_status`]: 'completed',
          [`polish32_var_${variantIndex}_persona`]: entry.persona,
          [`polish32_var_${variantIndex}_start_frame_url`]: startFrameUrl,
          [`polish32_var_${variantIndex}_video_url`]: uploaded.publicUrl,
          [`polish32_var_${variantIndex}_vidlab_system_run_id`]: systemRun.runId,
          [`polish32_var_${variantIndex}_voice_ref_url`]: voiceReferenceUrl,
          [`polish32_var_${variantIndex}_cost_usd_estimated`]: variantCost,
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
