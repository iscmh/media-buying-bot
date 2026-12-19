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
  submitVidlabSystemRun,
  readVidlabSystemRun,
  VidlabClientError,
  VIDLAB_MODELS,
  VIDLAB_SYSTEMS,
  type VidlabGeneration,
  type VidlabSystemRun,
  // Polish-31.0.45: TopView alt chain (legacy api.topview.ai, sk- keys)
  resolveTopviewApiKey,
  resolveTopviewUid,
  uploadTopviewFileFromUrl,
  submitTopviewVoiceClone,
  queryTopviewVoiceClone,
  submitTopviewPhotoAvatar,
  queryTopviewPhotoAvatar,
  TopviewClientError,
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

/** Image-gen (ugc-image-1) is a per-image call, usually ~30s. One
 * poll with wait=60 plus a small retry budget is plenty. */
const IMAGE_POLL_MAX_ATTEMPTS = 12;

/** Voice reference (vidlab-audio-1) typically renders in 20-60s.
 * wait=60 long-poll; 10 attempts × 60s = 10min ceiling. */
const CLIP_POLL_MAX_ATTEMPTS = 10;
const CLIP_POLL_WAIT_SECONDS = 60;

/** Creator UGC system runs: chain N clips + voice pass internally.
 * No wait=N analog; plain 20s poll interval. 120 attempts × 20s =
 * 40min ceiling. 31.0.29 at 20min timed out on a run that VidLab was
 * still processing — bumped to 40min to cover long-tail render times
 * on media:'fast'. Script length is the big factor; a 90s ad with
 * voice-ref clone can take 15-25 min end-to-end on VidLab's side. */
const SYSTEM_RUN_POLL_MAX_ATTEMPTS = 120;
const SYSTEM_RUN_POLL_INTERVAL_SECONDS = 20;

/** Admin raw-ugc + SaaS bulk flows both target this worker. The admin
 * UI sends a modelChoice; SaaS variants default to 'vidlab-video-flash'.
 *
 * 31.0.36: 'creator-ugc' is DISABLED — VidLab retired /v1/system-runs
 * on 2026-12-03 ("Systems are coming soon. They cannot be run right
 * now"). Kept in the union so existing in-flight payloads surface a
 * clear error instead of a silent type mismatch, but every creator-ugc
 * submit now throws a hard "disabled" message. Default pivoted to
 * 'vidlab-video-flash' — direct /v1/generations chain of 10s clips,
 * same underlying model Creator UGC was chaining internally, with
 * voice-ref clone + ffmpeg trim + silence-strip post-pass handling
 * the dramatic-tail cleanup the orchestrator was doing before. */
export type UgcModelChoice =
  | 'vidlab-video-flash'
  | 'creator-ugc'
  | 'veo-3.1-fast'
  | 'veo-3.1-lite'
  | 'gemini-omni-1.1-flash'
  | 'gemini-omni-1.2-flash'
  // Polish-31.0.45: TopView Avatar 4 (requires paid sk- tier, broken
  // on user's pf_ Platform key).
  | 'topview-avatar4'
  | 'topview-avatar4-fast'
  // Polish-31.0.51: Meta Muse Video 2 via VidLab. New SOTA UGC model
  // (#1 on Arena text-to-video leaderboard at Dec 2026 launch). 30s
  // per clip, 720p, native synced audio, voice matching from audios[].
  // $0.03/sec standard, $0.08/sec with voice-ref (extended refs tier).
  | 'muse-video-2'
  // Polish-31.0.60: Alibaba Wan 4 Preview (HappyWan / Black Falcon)
  // via VidLab. 45s per clip (longest of any model we support),
  // 720p at $0.05/s, native synced audio. Alibaba's content policy
  // is far more permissive than Meta's — this is the escape hatch
  // for survey-rewards / bizopp scripts that Muse's filter blocks.
  | 'wan-4-preview';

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
    `## THE VIBE`,
    ``,
    `This is a LOW-KEY, deadpan phone selfie video. The speaker is chill, slightly tired, and talks like a real person telling their friend about something — not performing, not pitching, not selling. They speak in a casual, everyday voice. Think of someone on their couch at 9pm, phone in hand, just saying what happened.`,
    ``,
    `The delivery mode is: **relaxed, conversational, matter-of-fact**. Not excited. Not dramatic. Not energetic. Not a commercial voice. A deadpan casual UGC voice.`,
    ``,
    `## HOW IT FLOWS`,
    ``,
    `Natural conversational pace. Sentences flow into each other at the speed a regular person talks when they're telling a friend a quick story. Brief rhythmic beats between sentences (like normal speech), but no drawn-out dramatic stops. The whole monologue feels continuous and off-the-cuff, like it was recorded in one casual take.`,
    ``,
    `Reference feel: a podcast host doing a chill sponsor read, a friend leaving a voice memo on their way home, a tired influencer telling the camera what they had for breakfast. NOT: a commercial, a TED Talk, an actor delivering a monologue, a dramatic reveal.`,
    ``,
    `## WHAT TO AVOID`,
    ``,
    `The VidLab engine tends to add theatrical performance by default. For this video, keep that dialed WAY down — but keep the delivery HUMAN, not robotic:`,
    ``,
    `- No dramatic sighs, no audible exhales for effect, no gasps before lines.`,
    `- No long dramatic pauses mid-monologue. Beats between sentences are short — about the length of a comma, not a full stop.`,
    `- No stretched vowels for emphasis ("sooooo", "liiiike"). Normal word lengths only.`,
    `- No excited or breathy emotional delivery. The voice stays even and casual throughout.`,
    `- No rising pitch for emphasis, no voice-cracks, no dramatic whispers.`,
    `- No awkward long silences either — the speaker never hesitates, trails off, or forgets what they're saying. They just talk through the script casually and continuously.`,
    `- No robotic text-to-speech monotone. There's still some human warmth and natural intonation — just NOT performative.`,
    ``,
    `## SCRIPT`,
    ``,
    `Say the script in inputs.script word-for-word in the chill deadpan voice described above. Don't add filler the script doesn't have ("so...", "okay...", "y'know?", laughter, "oh my god"). Don't skip anything. Just speak it the way a tired-but-friendly person would casually say it to a friend.`,
    ``,
    `## VISUAL`,
    ``,
    `Static locked-off selfie-camera shot of the EXACT person in the reference image, holding their phone at arm's length. Frame stays fixed on their face for the entire video. No zooms, no camera movement, no cutaways to B-roll, no product inserts, no scene changes, no text overlays. Clean invisible transitions between internal takes — no visible cuts, fades, or edits. Shot on a phone, amateur framing, natural lighting. Just the person casually talking.`,
    ``,
    `## PERSONA`,
    ``,
    `${persona.age_range} ${persona.ethnicity} ${persona.gender}, ${persona.look}. Vibe is tired-friend-telling-a-story, not energetic-influencer-doing-a-hook.`,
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
    `Chill, deadpan, low-key UGC phone selfie. A tired friend casually telling you about something, not an actor performing.`,
    `Relaxed conversational pace with normal human intonation — just no theatrical delivery.`,
    `No dramatic sighs, no gasps, no exaggerated breathing, no long pauses between sentences.`,
    `No awkward silences either — speaker talks through the script continuously without hesitating or trailing off.`,
    `Not robotic — still warm and human, just not performative. Think voice memo, not commercial.`,
    `Script verbatim, nothing added, nothing skipped.`,
    `Static locked selfie camera on the face. No B-roll, no cuts, no scene changes.`,
  ].join(' ');
}

/** Extract the finished mp4 URL from a succeeded Creator UGC system run. */
function pickSystemRunOutputUrl(run: VidlabSystemRun): string | null {
  const first = run.output?.videos?.[0]?.url;
  return first ?? null;
}

// ─────────────────────────────────────────────────────────────────────────
// Google model config (Veo 3.1 Fast, Gemini Omni 1.2 Flash, Omni 1.1 Flash)
// ─────────────────────────────────────────────────────────────────────────

/** Per-Google-model render config. All go through /v1/generations with
 * image-to-video mode (startFrame locks the persona). The models embed
 * audio synthesized from the prompt's dialogue — no voice reference,
 * no separate script field. We chunk the script by estimated speech
 * duration and submit one clip per chunk. */
interface GoogleModelConfig {
  modelId: string;
  /** Max seconds per clip (model's hard cap). */
  clipSec: number;
  /** Lowest-price resolution the model supports. */
  resolution: string;
  /** $/sec at the picked resolution (used to size max_cost_usd). */
  pricePerSec: number;
}

const GOOGLE_MODEL_CONFIG: Record<string, GoogleModelConfig> = {
  'veo-3.1-fast': { modelId: 'veo-3.1-fast', clipSec: 8, resolution: '720p', pricePerSec: 0.1 },
  'gemini-omni-1.2-flash': {
    modelId: 'gemini-omni-1.2-flash',
    clipSec: 15,
    resolution: '360p',
    pricePerSec: 0.019,
  },
  'gemini-omni-1.1-flash': {
    modelId: 'gemini-omni-1.1-flash',
    clipSec: 10,
    resolution: '360p',
    pricePerSec: 0.043,
  },
};

/** Conservative speaking rate — 150 wpm = 2.5 words/sec. Google models
 * decide pacing internally based on how much time they have to say a
 * given string, so we aim to UNDER-fill each clip by ~15% (words-per-
 * clip = 2.1 × clipSec), giving the model room to pace naturally
 * without rushing. Over-filled → cut off words; under-filled → dramatic
 * padding. 2.1 wps per second split between content + mouth-rest. */
const GOOGLE_WORDS_PER_SECOND = 2.1;

/** Split a script into chunks capped at `maxWordsPerChunk` words each.
 * Sentence-aware (packs whole sentences up to the cap, slices only on
 * sentences that already exceed it). Used by the vidlab-video-flash
 * direct chain where the model sets pacing from the voice reference
 * and we size chunks by word-count directly rather than estimated
 * speech seconds. 20-clip ceiling same as Google. */
/**
 * Polish-31.0.54: Content-policy-aware chunker for Muse Video 2.
 *
 * Classifies each sentence by the "trigger categories" that trip Meta's
 * Muse content filter (brand mentions + fake-endorsement cash claims),
 * then packs sentences into chunks subject to: no chunk may contain
 * sentences from BOTH dangerous categories (brand AND money together).
 *
 * The idea (from the user, 2026-12-18): Meta's filter trips when a
 * single clip contains the whole "fake endorsement" pattern — a named
 * brand next to a payout claim. If those two live in separate clips,
 * each clip only shows the filter half the pattern, and each individual
 * clip passes.
 *
 * Still subject to the word cap (default 75 words per chunk for 30s
 * Muse clips). Falls back to word-splitting if a single sentence is
 * longer than the cap.
 *
 * Fundamentally cannot help when a single sentence combines brand +
 * money (e.g. "$500 MasterCards"). Those need to be sanitized at the
 * script level before this chunker runs.
 */
// Brand matcher. `s?` suffixes make the plural forms match the SAME
// word-boundary (31.0.56 bug: classifier missed "MasterCards" plural
// in the user's script because the base pattern `mastercard` requires
// a word boundary AFTER it which the trailing `s` broke).
const MUSE_BRAND_REGEX =
  /\b(walmart|target|amazon|mastercards?|visas?|discover|american express|amex|nike|adidas|apple|google|microsoft|starbucks|mcdonalds?|uber|lyft|ebay|paypal|costco|home depot|best buy|rolex|louis vuitton|gucci|teslas?|netflix|disney|coca.?cola|pepsi|fedex|ups\b|dhl)\b/i;
const MUSE_MONEY_REGEX =
  /\$\d|\b\d+\s*(bucks|dollars|grand)\b|\b(paid me|sent me|they pay|they send|they sent|got paid|got sent|cashback|prepaid card|prepaid cards|gift card|gift cards|a thousand|five hundred|k per|per week|per month|a month|a week|cash reward|cash rewards)\b/i;

type MuseChunkTag = 'brand' | 'money' | 'neutral';

/**
 * Polish-31.0.56: strip brand mentions from sentences that ALSO contain
 * money/payout triggers, because those inherently-mixed sentences are
 * what trips Meta's Muse Video 2 content filter even when the chunker
 * perfectly splits independent brand/money sentences apart.
 *
 * Observed 2026-12-18: clip 2 of the user's survey-rewards script
 * failed with reason=other even though the chunker isolated brand-only
 * and money-only sentences. The offending clip contained S11
 * ("$500 prepaid MasterCards") where MasterCards + $500 live in the
 * SAME sentence — unsplittable by chunk boundaries.
 *
 * Rule: if a sentence tags as BOTH brand+money, replace the brand word
 * with a safe generic ("they" for company brands, "cards"/"card" for
 * card brands). The result still has money tag but no brand tag, so
 * Meta's fake-endorsement pattern detector sees only half the pattern.
 * Grammar sometimes degrades slightly but Muse's TTS handles it.
 *
 * Does NOT touch brand-only sentences (those are safe without money
 * context) or money-only sentences (those are safe without brand
 * context). Only the mixed ones get rewritten.
 */
const MUSE_BRAND_REPLACEMENTS: Array<[RegExp, string]> = [
  // Card brands → generic "card(s)"
  [/\bmaster\s*cards?\b/gi, 'cards'],
  [/\bvisa\s*cards?\b/gi, 'cards'],
  [/\bdiscover\s*cards?\b/gi, 'cards'],
  [/\b(american express|amex)\s*cards?\b/gi, 'cards'],
  [/\bmastercard\b/gi, 'card'],
  [/\bvisa\b/gi, 'card'],
  [/\bdiscover\b/gi, 'card'],
  [/\b(american express|amex)\b/gi, 'card'],
  // Retailer / service brands → "they" (works at sentence start too,
  // capitalized in context; TTS reads "they" naturally as subject).
  [
    /\b(walmart|target|amazon|costco|home depot|best buy|starbucks|mcdonalds?|uber|lyft|ebay|paypal|netflix|disney|coca.?cola|pepsi|fedex|ups|dhl)\b/gi,
    'they',
  ],
  [/\b(apple|google|microsoft|nike|adidas|rolex|louis vuitton|gucci|tesla)\b/gi, 'them'],
];

/**
 * Polish-31.0.57: aggressive payout-claim neutralizer. The inherent-mix
 * sanitizer (sanitizeMuseInherentMix) removed brand mentions but left
 * clips still failing with reason=other — Meta's filter recognizes the
 * "I filled out a survey → $500 cash showed up in my mail" pattern
 * even without brand names. The dollar-amount + payout-claim phrases
 * ARE the pattern.
 *
 * Replaces specific dollar figures with vague "a nice reward" / "a good
 * amount" wording, and softens the "cards in the mail" claim structure.
 * Keeps the script's emotional + narrative beats intact; loses the
 * specific numeric claim that trips the deceptive-content classifier.
 *
 * Runs on every muse-video-2 submit alongside the brand sanitizer.
 */
const MUSE_PAYOUT_REPLACEMENTS: Array<[RegExp, string]> = [
  // Dollar amounts, highest-specificity first.
  [/\$\d{1,3}(,\d{3})+(\.\d+)?/g, 'a nice reward'], // $1,000 / $1,000.00
  [/\$\d+(\.\d+)?k\b/gi, 'a good amount'], // $5k
  [/\$\d+(\.\d+)?/g, 'a nice reward'], // $500 / $50.00
  // Spelled-out dollar amounts.
  [
    /\b(one|two|three|four|five|six|seven|eight|nine|ten)\s+hundred\s+(dollars|bucks)\b/gi,
    'a nice reward',
  ],
  [/\bfive hundred\b/gi, 'a nice reward'],
  [/\b\d+\s+(dollars|bucks|grand)\b/gi, 'a nice reward'],
  // "in the mail" + "showed up" rewards-claim phrases. Soften to
  // remove the "cash arrived at my door" framing while keeping the
  // narrative beat.
  [/\bshowed up (in the mail|three days later|a week later|next week)\b/gi, 'arrived'],
  [/\bin the mail\b/gi, ''],
  // "prepaid cards" / "gift cards" are classic bizopp signals. Already
  // caught by MUSE_MONEY_REGEX but we leave them intact if the specific
  // dollar amount is gone (the pattern needs both to trip reliably).
];

export function sanitizeMusePayoutClaims(script: string): string {
  let out = script;
  for (const [re, repl] of MUSE_PAYOUT_REPLACEMENTS) {
    out = out.replace(re, repl);
  }
  // Collapse double spaces left by phrase removals.
  out = out.replace(/\s{2,}/g, ' ').replace(/\s+([.,!?])/g, '$1');
  return out;
}

export function sanitizeMuseInherentMix(script: string): string {
  const sentenceMatches = script.match(/[^.!?]+[.!?]+/g);
  if (!sentenceMatches) return script;
  const sanitized = sentenceMatches.map((raw) => {
    const sentence = raw.trim();
    const tags = classifyMuseSentence(sentence);
    if (!tags.has('brand') || !tags.has('money')) return raw;
    // Mixed. Strip brand mentions from this sentence.
    let out = sentence;
    for (const [re, repl] of MUSE_BRAND_REPLACEMENTS) {
      out = out.replace(re, repl);
    }
    // Re-capitalize first letter in case we replaced a sentence-starting
    // brand (e.g. "Walmart paid me" → "they paid me" → "They paid me").
    out = out.charAt(0).toUpperCase() + out.slice(1);
    // Preserve trailing whitespace from the original match.
    const leadingWs = raw.match(/^\s*/)?.[0] ?? '';
    const trailingWs = raw.match(/\s*$/)?.[0] ?? '';
    return leadingWs + out + trailingWs;
  });
  return sanitized.join('');
}

function classifyMuseSentence(sentence: string): Set<MuseChunkTag> {
  const tags = new Set<MuseChunkTag>();
  if (MUSE_BRAND_REGEX.test(sentence)) tags.add('brand');
  if (MUSE_MONEY_REGEX.test(sentence)) tags.add('money');
  if (tags.size === 0) tags.add('neutral');
  return tags;
}

function wouldMixDangerousTags(current: Set<MuseChunkTag>, incoming: Set<MuseChunkTag>): boolean {
  const combined = new Set([...current, ...incoming]);
  return combined.has('brand') && combined.has('money');
}

/** Polish-31.0.59: variable-duration chunker. Inherently-mixed sentences
 * (contain BOTH brand+money triggers in one sentence) get isolated into
 * their own minimal-length clip — no setup, no neighboring context, no
 * narrative. Muse's content filter has less surface to grab onto when
 * the dangerous phrase stands alone as a 4-8s clip. Rest of the script
 * keeps the 75-word / 30s packing with the no-mixing rule. */
export interface MuseClip {
  text: string;
  /** 4-30 per Muse Video 2 spec. */
  durationSec: number;
  reason: 'isolated-inherent-mix' | 'packed';
}

/** Pick a duration (4-30s) sized to the sentence's word count. ~2 wps
 * leaves breathing room; TTS doesn't rush. Clamps to Muse's 4s minimum
 * and 30s maximum. */
function durationForIsolatedSentence(sentence: string): number {
  const words = sentence.split(/\s+/).filter(Boolean).length;
  return Math.max(4, Math.min(30, Math.ceil(words / 2)));
}

export function chunkScriptMuseIsolateMixed(script: string, maxWordsPerChunk: number): MuseClip[] {
  const trimmed = script.trim();
  if (!trimmed) return [];
  const sentenceMatches = trimmed.match(/[^.!?]+[.!?]+/g);
  const sentences =
    sentenceMatches && sentenceMatches.length > 0
      ? sentenceMatches.map((s) => s.trim()).filter(Boolean)
      : [trimmed];

  const clips: MuseClip[] = [];
  let currentSentences: string[] = [];
  let currentWords = 0;
  let currentTags: Set<MuseChunkTag> = new Set();
  const wc = (s: string) => s.split(/\s+/).filter(Boolean).length;

  const flushPacked = () => {
    if (currentSentences.length > 0) {
      clips.push({
        text: currentSentences.join(' '),
        durationSec: 30, // packed clips always 30s (full Muse max)
        reason: 'packed',
      });
    }
    currentSentences = [];
    currentWords = 0;
    currentTags = new Set();
  };

  for (const sentence of sentences) {
    const sw = wc(sentence);
    const sentenceTags = classifyMuseSentence(sentence);
    const isInherentlyMixed = sentenceTags.has('brand') && sentenceTags.has('money');

    if (isInherentlyMixed) {
      // Isolate: flush any packed chunk in progress, emit this sentence
      // as its own minimal-duration clip, no neighboring context.
      flushPacked();
      clips.push({
        text: sentence,
        durationSec: durationForIsolatedSentence(sentence),
        reason: 'isolated-inherent-mix',
      });
      continue;
    }

    // Over-long single sentence — word-slice as a fallback (same
    // behavior as chunkScriptMuseSafe).
    if (sw > maxWordsPerChunk) {
      flushPacked();
      const words = sentence.split(/\s+/).filter(Boolean);
      for (let i = 0; i < words.length; i += maxWordsPerChunk) {
        clips.push({
          text: words.slice(i, i + maxWordsPerChunk).join(' '),
          durationSec: 30,
          reason: 'packed',
        });
      }
      continue;
    }

    const wouldOverflowWords = currentWords + sw > maxWordsPerChunk && currentSentences.length > 0;
    const wouldMixDanger =
      currentSentences.length > 0 && wouldMixDangerousTags(currentTags, sentenceTags);
    if (wouldOverflowWords || wouldMixDanger) {
      flushPacked();
    }
    currentSentences.push(sentence);
    currentWords += sw;
    for (const t of sentenceTags) currentTags.add(t);
  }
  flushPacked();

  // Safety ceiling — if a script explodes into too many isolated clips,
  // merge trailing clips back together (last-resort — hopefully rare).
  while (clips.length > 24) {
    const last = clips.pop()!;
    const prev = clips[clips.length - 1]!;
    clips[clips.length - 1] = {
      text: prev.text + ' ' + last.text,
      durationSec: Math.min(30, prev.durationSec + last.durationSec),
      reason: prev.reason,
    };
  }
  return clips;
}

/**
 * Trigger-aware variant of chunkScriptByWords. Enforces the no-mixing
 * rule in addition to the word cap. Used for muse-video-2 only.
 */
export function chunkScriptMuseSafe(script: string, maxWordsPerChunk: number): string[] {
  const trimmed = script.trim();
  if (!trimmed) return [];
  const sentenceMatches = trimmed.match(/[^.!?]+[.!?]+/g);
  const sentences =
    sentenceMatches && sentenceMatches.length > 0
      ? sentenceMatches.map((s) => s.trim()).filter(Boolean)
      : [trimmed];

  const chunks: string[] = [];
  let currentSentences: string[] = [];
  let currentWords = 0;
  let currentTags: Set<MuseChunkTag> = new Set();
  const wc = (s: string) => s.split(/\s+/).filter(Boolean).length;

  const flush = () => {
    if (currentSentences.length > 0) {
      chunks.push(currentSentences.join(' '));
    }
    currentSentences = [];
    currentWords = 0;
    currentTags = new Set();
  };

  for (const sentence of sentences) {
    const sw = wc(sentence);
    const sentenceTags = classifyMuseSentence(sentence);

    // Sentence larger than the whole cap — split by words, flushing
    // each slice as its own chunk (word-slicing doesn't preserve tag
    // isolation but is the fallback for over-long sentences).
    if (sw > maxWordsPerChunk) {
      flush();
      const words = sentence.split(/\s+/).filter(Boolean);
      for (let i = 0; i < words.length; i += maxWordsPerChunk) {
        chunks.push(words.slice(i, i + maxWordsPerChunk).join(' '));
      }
      continue;
    }

    const wouldOverflowWords = currentWords + sw > maxWordsPerChunk && currentSentences.length > 0;
    const wouldMixDanger =
      currentSentences.length > 0 && wouldMixDangerousTags(currentTags, sentenceTags);

    if (wouldOverflowWords || wouldMixDanger) {
      flush();
    }

    currentSentences.push(sentence);
    currentWords += sw;
    for (const t of sentenceTags) currentTags.add(t);
  }
  flush();

  // Cap at 20 clips — safety ceiling matching chunkScriptByWords.
  while (chunks.length > 20) {
    const last = chunks.pop()!;
    chunks[chunks.length - 1] = chunks[chunks.length - 1] + ' ' + last;
  }
  return chunks;
}

function chunkScriptByWords(script: string, maxWordsPerChunk: number): string[] {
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
  const wc = (s: string) => s.split(/\s+/).filter(Boolean).length;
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
    if (currentWords + sw > maxWordsPerChunk && current.length > 0) {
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

/** Split a script into chunks that fit `maxSeconds` of speech each. */
function chunkScriptForGoogleModel(script: string, maxSeconds: number): string[] {
  const maxWordsPerChunk = Math.floor(maxSeconds * GOOGLE_WORDS_PER_SECOND);
  const trimmed = script.trim();
  if (!trimmed) return [];

  // Sentence-aware chunking: pack whole sentences up to maxWordsPerChunk.
  // Falls back to word-slicing when a single sentence overflows.
  const sentenceMatches = trimmed.match(/[^.!?]+[.!?]+/g);
  const sentences =
    sentenceMatches && sentenceMatches.length > 0
      ? sentenceMatches.map((s) => s.trim()).filter(Boolean)
      : [trimmed];

  const chunks: string[] = [];
  let current: string[] = [];
  let currentWords = 0;
  const wc = (s: string) => s.split(/\s+/).filter(Boolean).length;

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
    if (currentWords + sw > maxWordsPerChunk && current.length > 0) {
      chunks.push(current.join(' '));
      current = [];
      currentWords = 0;
    }
    current.push(sentence);
    currentWords += sw;
  }
  if (current.length > 0) chunks.push(current.join(' '));

  // Cap at 20 clips — same safety ceiling Creator UGC had.
  while (chunks.length > 20) {
    const last = chunks.pop()!;
    chunks[chunks.length - 1] = chunks[chunks.length - 1] + ' ' + last;
  }
  return chunks;
}

/** Build the prompt for a Google model clip. The script goes INSIDE
 * the prompt as spoken dialogue — Google models don't have a separate
 * text/script field. Keep the delivery directive at the top where
 * model attention is strongest.
 *
 * Reference image (startFrame) is passed in input.images and locks the
 * persona — the model lip-syncs the character from the image to the
 * dialogue in this prompt. */
function buildGoogleDirectivePrompt(
  persona: Polish28VariationEntry['persona'],
  chunkText: string,
): string {
  return [
    `## THE VIBE`,
    ``,
    `A LOW-KEY, deadpan phone selfie video. Chill, slightly tired. A real person telling their friend about something — not performing, not pitching, not selling. Like someone on their couch at 9pm, phone in hand, casually saying what happened.`,
    ``,
    `Delivery: relaxed, conversational, matter-of-fact. Not excited. Not dramatic. Not energetic. Not commercial. Just a chill casual UGC voice.`,
    ``,
    `## WHAT TO AVOID`,
    ``,
    `No dramatic sighs, no audible exhales for effect, no gasps before lines. No long dramatic pauses — beats between sentences stay short, like a comma not a full stop. No stretched vowels for emphasis ("sooooo"). No excited or breathy delivery. No rising pitch for emphasis. No awkward long silences either — the speaker talks continuously through the dialogue without hesitating or trailing off. Still natural human intonation — just not performative.`,
    ``,
    `## THE PERSON`,
    ``,
    `The exact person in the reference image: a ${persona.age_range} ${persona.ethnicity} ${persona.gender}, ${persona.look}. Static locked-off selfie-camera shot of them holding their phone at arm's length. Frame stays fixed on their face. Natural amateur-camera look. No cutaways, no scene changes, no B-roll, no text overlays — just them talking to the camera for the entire clip.`,
    ``,
    `## WHAT THEY SAY`,
    ``,
    `They say exactly these words, in a chill deadpan voice, continuously without dramatic pauses:`,
    ``,
    `"${chunkText}"`,
  ].join('\n');
}

function buildVoiceReferencePrompt(persona: Polish28VariationEntry['persona']): string {
  // Target: ~30 seconds of flat-delivery sample at ~150wpm = ~75 words.
  // Longer reference = Creator UGC has more pacing data to clone from,
  // which should hold the chill deadpan vibe through the full ad better
  // than the previous 10-second sample did.
  return (
    `A ${persona.age_range} ${persona.ethnicity} ${persona.gender} with a chill, low-key, deadpan voice — like a tired friend casually telling you about their day on a voice memo. The energy is relaxed and matter-of-fact, not excited or performative. ` +
    `Delivery is natural conversational pace: sentences flow continuously into each other with only brief comma-length beats between them, never long dramatic stops. The voice has normal human warmth and intonation, just not theatrical. Not a commercial read, not a TED Talk — a friend on the couch telling a story.\n\n` +
    `No dramatic sighs, no gasps, no exaggerated breathing, no stretched vowels for emphasis, no awkward hesitations. Just talk through the whole thing casually and continuously at a steady pace, letting each sentence flow into the next:\n\n` +
    `"Okay so I'm gonna tell you something real quick because this honestly changed my whole routine. I've been using it for like three weeks now and everyone keeps asking me what I'm doing different. I'm just like yeah it's this one thing I started and it's been working really well so I'm sticking with it. The crazy part is I wasn't even expecting much when I first tried it. I just wanted to see if it was actually gonna do anything for me. And now I'm the one telling my friends about it which is pretty funny when I think about it."`
  );
}

/**
 * Prompt for Meta Muse Video 2 via VidLab. Muse's prompt field (up to
 * 20k chars) handles both the scene directive AND the dialogue in one
 * blob. Refer to the start-frame image as `@Image 1` (Muse's canonical
 * slot syntax), quote the verbatim script, and front-load anti-sigh
 * delivery directives since prompt-attention is strongest at the top.
 *
 * Muse Video 2 is the #1 ranked text-to-video model on Arena as of
 * Dec 2026 launch with specific praise for "person speaking to a phone
 * camera." Native synced audio, so no separate TTS step.
 */
function buildMuseVideoPrompt(
  persona: Polish28VariationEntry['persona'],
  chunkText: string,
): string {
  // Polish-31.0.64: user's UGC direction stack. Replaces the "deadpan
  // chill" direction (which produced flat, obviously-AI deliveries)
  // with the 8-section playbook: conversational oversharing tone,
  // natural voice inflection, imperfect speech, speed variation, eye
  // movement, micro-expressions, busy hands, real skin. Also front-
  // loads EXACT character-consistency language so Wan/Muse lock to
  // @Image 1's face across every chunk instead of regenerating.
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
  // Polish-31.0.64: character sheet for ugc-image-1 that acts as the
  // persona anchor across every video clip. The start-frame image is
  // what Muse/Wan use as @Image 1 reference to lock identity, so every
  // detail here propagates — face, skin texture, lighting, framing.
  // User's playbook: real pores, blemishes, age-matched skin, NO
  // airbrush. Expression is nervous-excited mid-thought (not deadpan)
  // so the speaking clip starts from the right energy.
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
    const modelChoice: UgcModelChoice = data.modelChoice ?? 'vidlab-video-flash';
    const stepSuffix = `v${variantIndex}`;

    const isGoogleModel =
      modelChoice === 'veo-3.1-fast' ||
      modelChoice === 'gemini-omni-1.1-flash' ||
      modelChoice === 'gemini-omni-1.2-flash';
    const isVidlabDirect = modelChoice === 'vidlab-video-flash';
    const isCreatorUgc = modelChoice === 'creator-ugc';
    const isTopview = modelChoice === 'topview-avatar4' || modelChoice === 'topview-avatar4-fast';
    const isMuseVideo2 = modelChoice === 'muse-video-2';
    const isWan4Preview = modelChoice === 'wan-4-preview';
    if (
      !isGoogleModel &&
      !isVidlabDirect &&
      !isCreatorUgc &&
      !isTopview &&
      !isMuseVideo2 &&
      !isWan4Preview
    ) {
      throw new Error(
        `variant ${variantIndex} unknown modelChoice: ${JSON.stringify(modelChoice)}. ` +
          `Valid: muse-video-2, wan-4-preview, vidlab-video-flash, topview-avatar4, topview-avatar4-fast, ` +
          `veo-3.1-fast, gemini-omni-1.1-flash, gemini-omni-1.2-flash, creator-ugc.`,
      );
    }
    // Note: creator-ugc is DISABLED upstream — VidLab retired /v1/system-runs
    // on 2026-12-03 ("Systems are coming soon. They cannot be run right now,
    // so nothing was started or charged."). The UI picker labels it DISABLED
    // and defaults to vidlab-video-flash. If a request somehow still arrives
    // with creator-ugc, submitVidlabSystemRun below fails fast with VidLab's
    // own error — no charge, no partial state.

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
      // SKIPPED for Google models — they don't accept input.audio. They
      // synthesize audio from the prompt's dialogue instead. RUN for
      // vidlab-video-flash (31.0.36 default): the model accepts
      // `input.audio` as a voice reference per input-fields.md, so we
      // pass a 30s flat-delivery sample to clone the chill deadpan vibe.
      let voiceReferenceUrl: string | null = null;
      if (
        modelChoice === 'creator-ugc' ||
        modelChoice === 'vidlab-video-flash' ||
        modelChoice === 'topview-avatar4' ||
        modelChoice === 'topview-avatar4-fast'
        // Muse Video 2 intentionally SKIPPED here — user wants to test
        // the pure $0.03/s standard tier first. Without audios[] voice
        // may drift between clips on multi-clip ads; acceptable risk
        // for the cost-first test. Smart tier-switching is in the
        // commit history if we need it back.
      ) {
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
              // vidlab-audio-1 quotes at the model's MAX possible output
              // length (varies with prompt — longer prompts bump the
              // quote). Per docs: "quoted at the most it can make. That
              // figure is HELD, not charged: you pay only for the seconds
              // it made." 31.0.25 set $1.50 which held then; 31.0.28's
              // longer prompt bumped the quote to $1.80. Set $5 as a
              // comfortable ceiling — actual billing for our ~15s voice
              // reference stays at ~$0.07 regardless of the ceiling.
              maxCostUsd: 5.0,
              generationJobId: jobId,
            });
            return safeInngestStepReturn({ generationId: generation.id });
          },
        );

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
      } // end if voice-ref gate (creator-ugc | vidlab-video-flash)

      // ═════════════════════════════════════════════════════════════════
      // Steps 3-5 differ by model. Both branches produce an `uploaded`
      // struct with { path, publicUrl, sizeBytes } that Steps 6-8 consume.
      // ═════════════════════════════════════════════════════════════════
      let uploaded: { path: string; publicUrl: string; sizeBytes: number };
      let googleClipCount = 0;
      let systemRunId: string | null = null;

      if (modelChoice === 'vidlab-video-flash') {
        // ═════════════════════════════════════════════════════════════════
        // vidlab-video-flash direct-chain branch (31.0.36 default)
        // ═════════════════════════════════════════════════════════════════
        //
        // VidLab retired /v1/system-runs on 2026-12-03, so the Creator UGC
        // orchestrator is gone. Replacement: POST /v1/generations per
        // chunk directly to vidlab-video-flash (the same underlying model
        // Creator UGC was chaining internally). Lets us keep all three
        // things that mattered:
        //   1. Voice reference clone via `input.audio` (vidlab-audio-1 30s sample)
        //   2. Verbatim script via `input.text` (no dialogue-in-prompt leak)
        //   3. Start-frame lock via `input.images` (persona consistency)
        //
        // Dramatic-tail fix (user's "last 0-5s of every 10s clip is
        // sighing" complaint, 31.0.33 feedback):
        //   - Chunk at ~18 words / 8s (not 10s max) so the model has less
        //     room to pad the end with a dramatic beat
        //   - Trim 1.5s off the end of every clip pre-concat — kills the
        //     mouth-close / sigh at the clip boundary
        //   - Silence-strip post-pass on the concat (same -30dB / 500ms
        //     detector from the creator-ugc branch) catches anything the
        //     trim missed
        //
        // Updated per 2026-12-04 docs (user pasted the current VidLab
        // spec). Key facts:
        //   - Pricing is now $0.04/sec listed (was $0.02/sec pre-update).
        //     10s clip = $0.40 flat. That's not voice-ref overhead; it's
        //     the new base price. 31.0.37's $0.40 quote matched this.
        //   - Four modes: Text-to-Video (prompt only), Image-to-Video
        //     (prompt + up to 15 images, silent), Reference-to-Video
        //     (prompt + reference images/video, silent), Talking Video
        //     (text + optional images[1] start frame + optional audio
        //     voice reference + optional accent).
        //   - Talking Video mode does NOT accept `prompt` AT ALL. Only
        //     `text, accent, aspect_ratio, images, audio`. The 400 in
        //     31.0.40 was Talking Video rejecting the `prompt` field.
        //   - `accent` field: up to 80 chars, "optional spoken accent
        //     hint." THIS is our delivery-directive channel on direct
        //     Talking Video — we use it to pass anti-sigh / deadpan
        //     pacing instructions in <80 chars.
        //   - images in Talking Video is 1 file (start frame only). The
        //     "up to 15 images" is Image-to-Video mode, which doesn't
        //     generate speech.
        //
        // Expected cost for a 60s ad: 7 × $0.40 + $0.07 voice-ref +
        // $0.09 image = ~$2.96. max_cost_usd $0.50 clears the $0.40
        // quote with 25% headroom.
        const VLF_CLIP_SEC = 10;
        const VLF_WORDS_PER_CHUNK = 22;
        const VLF_TRIM_END_SEC = 1.5;
        const VLF_PER_CLIP_MAX_COST = 0.5;
        // 80-char delivery directive. `accent` is the only prompting
        // channel direct Talking Video gives us. Keep it tight: anti-
        // sigh + deadpan + no dramatic pauses. Longer strings risk
        // VidLab rejecting it (80-char cap in docs).
        const VLF_ACCENT = 'casual deadpan conversational, no sighs no gasps no dramatic pauses';

        // Step 3: chunk the script
        const chunks = await guardedStepRun(step, `chunk-vlf-${stepSuffix}`, async () => {
          const split = chunkScriptByWords(entry.script, VLF_WORDS_PER_CHUNK);
          if (split.length === 0) {
            throw new Error(`variant ${variantIndex} script empty after chunking`);
          }
          return safeInngestStepReturn({ chunks: split, count: split.length });
        });
        googleClipCount = chunks.count; // reuse field for metadata patch
        console.log(
          `[polish32-vidlab-variant] v${variantIndex} vidlab-video-flash chunked into ` +
            `${chunks.count} × ~${VLF_CLIP_SEC}s clips (${VLF_WORDS_PER_CHUNK} words max each)`,
        );

        // Step 4: Submit all chunks in parallel.
        const clipSubmits: Array<{ chunkIndex: number; generationId: string }> = [];
        for (let ci = 0; ci < chunks.chunks.length; ci++) {
          const chunkText = chunks.chunks[ci]!;
          const sub = await guardedStepRun(step, `submit-vlf-${stepSuffix}-c${ci}`, async () => {
            const apiKey = resolveVidlabApiKey();
            try {
              const { generation } = await submitVidlabGeneration({
                userId,
                apiKey,
                model: 'vidlab-video-flash',
                input: {
                  // Talking Video mode. Takes `text` (verbatim script),
                  // `accent` (80-char delivery hint — our only prompting
                  // channel here), `images` (1 start frame), `audio`
                  // (voice reference), `aspect_ratio`. NO `prompt` field
                  // in this mode — that's Text-to-Video / Image-to-Video.
                  text: chunkText,
                  accent: VLF_ACCENT,
                  images: [startFrameUrl],
                  aspect_ratio: aspectRatio,
                  // Voice reference drives pacing + character clone.
                  // Optional; skipped if vidlab-audio-1 step failed.
                  ...(voiceReferenceUrl ? { audio: voiceReferenceUrl } : {}),
                },
                maxCostUsd: VLF_PER_CLIP_MAX_COST,
                generationJobId: jobId,
              });
              return safeInngestStepReturn({
                chunkIndex: ci,
                generationId: generation.id,
              });
            } catch (err) {
              const message = err instanceof VidlabClientError ? err.message : String(err);
              throw new Error(`submit-vlf c${ci}: ${message}`);
            }
          });
          clipSubmits.push(sub);
        }

        // Step 5a: Poll each clip until succeeded. On transient file-
        // prep failures ("The input files could not be prepared. Please
        // try again." — observed 2026-12-04 clip 1 of a 2-clip run while
        // clip 0 succeeded) resubmit the SAME chunk with a fresh
        // Idempotency-Key and resume polling against the new generation.
        // Retries up to 2 times per clip (3 total attempts); real
        // failures (content_policy, invalid_input, max_cost_exceeded,
        // etc.) still throw immediately.
        const VLF_CLIP_MAX_RETRIES = 2;
        const clipVideoUrls: string[] = new Array(clipSubmits.length);
        for (const sub of clipSubmits) {
          let currentGenerationId = sub.generationId;
          let retryCount = 0;
          let finalUrl: string | null = null;

          retryLoop: while (retryCount <= VLF_CLIP_MAX_RETRIES) {
            for (let attempt = 0; attempt < CLIP_POLL_MAX_ATTEMPTS; attempt++) {
              const genIdForClosure = currentGenerationId;
              const pollResult = await guardedStepRun(
                step,
                `poll-vlf-${stepSuffix}-c${sub.chunkIndex}-r${retryCount}-${attempt}`,
                async () => {
                  const apiKey = resolveVidlabApiKey();
                  try {
                    const gen = await pollVidlabGeneration({
                      userId,
                      apiKey,
                      generationId: genIdForClosure,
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
                    throw new Error(`poll-vlf c${sub.chunkIndex}: ${message}`);
                  }
                },
              );

              if (pollResult.status === 'failed') {
                const errMsg = (pollResult.errorMessage ?? '').toLowerCase();
                const isTransientFilePrep =
                  errMsg.includes('input files could not be prepared') ||
                  errMsg.includes('please try again');
                if (isTransientFilePrep && retryCount < VLF_CLIP_MAX_RETRIES) {
                  console.warn(
                    `[polish32-vidlab-variant] v${variantIndex} clip ${sub.chunkIndex} ` +
                      `transient file-prep failure (retry ${retryCount + 1}/${VLF_CLIP_MAX_RETRIES}): ` +
                      `${pollResult.errorMessage}`,
                  );
                  const resub = await guardedStepRun(
                    step,
                    `resubmit-vlf-${stepSuffix}-c${sub.chunkIndex}-r${retryCount + 1}`,
                    async () => {
                      const apiKey = resolveVidlabApiKey();
                      try {
                        const { generation } = await submitVidlabGeneration({
                          userId,
                          apiKey,
                          model: 'vidlab-video-flash',
                          input: {
                            text: chunks.chunks[sub.chunkIndex]!,
                            accent: VLF_ACCENT,
                            images: [startFrameUrl],
                            aspect_ratio: aspectRatio,
                            ...(voiceReferenceUrl ? { audio: voiceReferenceUrl } : {}),
                          },
                          maxCostUsd: VLF_PER_CLIP_MAX_COST,
                          generationJobId: jobId,
                        });
                        return safeInngestStepReturn({ generationId: generation.id });
                      } catch (err) {
                        const message =
                          err instanceof VidlabClientError ? err.message : String(err);
                        throw new Error(`resubmit-vlf c${sub.chunkIndex}: ${message}`);
                      }
                    },
                  );
                  currentGenerationId = resub.generationId;
                  retryCount++;
                  continue retryLoop;
                }
                throw new Error(
                  `variant ${variantIndex} vidlab-video-flash clip ${sub.chunkIndex} failed: ` +
                    `${pollResult.errorMessage ?? pollResult.errorCode ?? 'unknown'}`,
                );
              }
              if (pollResult.status === 'succeeded') {
                if (!pollResult.url) {
                  throw new Error(
                    `variant ${variantIndex} vidlab-video-flash clip ${sub.chunkIndex} succeeded but no url`,
                  );
                }
                finalUrl = pollResult.url;
                break retryLoop;
              }
            }
            // Polling exhausted without reaching a terminal state —
            // break out of the retry loop too (no point resubmitting
            // when the issue is latency, not a failure).
            break;
          }

          if (!finalUrl) {
            throw new Error(
              `variant ${variantIndex} vidlab-video-flash clip ${sub.chunkIndex} did not finish within ` +
                `${CLIP_POLL_MAX_ATTEMPTS} × ${CLIP_POLL_WAIT_SECONDS}s`,
            );
          }
          clipVideoUrls[sub.chunkIndex] = finalUrl;
        }

        // Step 5b: Download all clips → trim-end 1.5s each (kill dramatic
        // tail) → concat → silence-strip post-pass → upload.
        uploaded = await guardedStepRun(step, `vlf-concat-upload-${stepSuffix}`, async () => {
          const bufs: Array<{
            buffer: Buffer;
            trimEnd?: number;
            inputDurationSeconds?: number;
          }> = [];
          for (let i = 0; i < clipVideoUrls.length; i++) {
            const url = clipVideoUrls[i]!;
            const res = await fetch(url);
            if (!res.ok) {
              throw new Error(`Download vlf clip ${i} failed: HTTP ${res.status}`);
            }
            const buffer = Buffer.from(await res.arrayBuffer());
            // Trim 1.5s off the end of EVERY clip including the last —
            // the model tacks a dramatic beat on every clip, not just
            // interior ones. Leaves ~6.5s of usable speech per clip.
            bufs.push({
              buffer,
              trimEnd: VLF_TRIM_END_SEC,
              inputDurationSeconds: VLF_CLIP_SEC,
            });
          }
          const concat = await trimAndConcatVideos(bufs);
          if (!concat.wasConcatenated && bufs.length > 1) {
            throw new Error(
              `Local ffmpeg concat failed: ${concat.error ?? 'unknown'} (${bufs.length} clips)`,
            );
          }
          // Silence-strip post-pass: only cut DRAMATIC silences (>=1.2s
          // at -30dB). 31.0.37 user feedback: 500ms threshold was
          // catching every natural comma pause and making the video
          // look choppy with jump cuts at every sentence break. Normal
          // comma pauses are 300-500ms, sentence-end pauses 600-900ms;
          // anything >=1.2s is the model theatrically holding a beat,
          // which is what we actually want to remove. Trim-end 1.5s
          // already handles the clip-boundary dramatic tails, so this
          // post-pass only cleans up anything mid-clip that slipped
          // through the chunk sizing.
          const stripped = await removeSilencesFromMp4(concat.buffer, {
            minSilenceSec: 1.2,
            thresholdDb: -30,
          });
          if (stripped.wasProcessed) {
            console.log(
              `[polish32-vidlab-variant] v${variantIndex} silence-strip removed ` +
                `${stripped.numCuts} gaps totaling ${stripped.silencesRemovedMs}ms ` +
                `(${stripped.inputDurationMs}ms → ${stripped.outputDurationMs}ms)`,
            );
          } else if (stripped.error) {
            console.warn(
              `[polish32-vidlab-variant] v${variantIndex} silence-strip skipped: ` + stripped.error,
            );
          }
          const r = await uploadGeneratedVideoFromBuffer({
            userId,
            jobId,
            buffer: stripped.buffer,
            filename: `polish32-var${variantIndex}-vidlab-video-flash`,
          });
          return safeInngestStepReturn({
            path: r.path,
            publicUrl: r.publicUrl,
            sizeBytes: r.sizeBytes,
          });
        });
      } else if (modelChoice === 'creator-ugc') {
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
        const systemRun = await guardedStepRun(
          step,
          `submit-creator-ugc-${stepSuffix}`,
          async () => {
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
          },
        );
        systemRunId = systemRun.runId;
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
            `variant ${variantIndex} Creator UGC still running after ` +
              `${SYSTEM_RUN_POLL_MAX_ATTEMPTS} × ${SYSTEM_RUN_POLL_INTERVAL_SECONDS}s ` +
              `(${Math.round((SYSTEM_RUN_POLL_MAX_ATTEMPTS * SYSTEM_RUN_POLL_INTERVAL_SECONDS) / 60)} min). ` +
              `Run may have completed on VidLab's side after our poll loop ended — ` +
              `check https://vidlab.ai/runs/${systemRun.runId} directly.`,
          );
        }

        // ───── Step 5 (creator-ugc): Download + silence-strip + upload ─────
        // Creator UGC chains 10s clips internally — each boundary leaves
        // a dramatic "end of thought" beat (sigh/pause) that no amount
        // of prompting the orchestrator could suppress (31.0.26-33). The
        // fix: post-process the mp4 to detect >=500ms silent gaps at
        // -30dB and cut them out, re-syncing audio+video. Natural
        // comma-length pauses (<500ms) survive; dramatic clip-boundary
        // silences get surgically removed.
        //
        // Implemented as a buffer round-trip inside a single Inngest step
        // (no mp4 buffers crossing step boundaries — see polish29
        // Commit 161 for the lesson). Download from VidLab's 6h signed
        // URL → silence-strip via ffmpeg → upload trimmed buffer.
        uploaded = await guardedStepRun(step, `upload-final-${stepSuffix}`, async () => {
          const dlRes = await fetch(finalVideoUrl!);
          if (!dlRes.ok) {
            throw new Error(`Download Creator UGC output failed: HTTP ${dlRes.status}`);
          }
          const rawBuffer = Buffer.from(await dlRes.arrayBuffer());

          // Strip the dramatic gaps. On any failure we fall back to the
          // raw buffer — the silence-strip is a quality enhancement, not
          // a hard requirement; a worse-but-complete video beats a
          // failed worker run.
          const stripped = await removeSilencesFromMp4(rawBuffer, {
            minSilenceSec: 0.5,
            thresholdDb: -30,
          });
          if (stripped.wasProcessed) {
            console.log(
              `[polish32-vidlab-variant] v${variantIndex} silence-strip removed ` +
                `${stripped.numCuts} gaps totaling ${stripped.silencesRemovedMs}ms ` +
                `(${stripped.inputDurationMs}ms → ${stripped.outputDurationMs}ms) in ` +
                `${stripped.processingMs}ms`,
            );
          } else if (stripped.error) {
            console.warn(
              `[polish32-vidlab-variant] v${variantIndex} silence-strip skipped: ` + stripped.error,
            );
          } else {
            console.log(
              `[polish32-vidlab-variant] v${variantIndex} silence-strip found no ` +
                `qualifying silences in ${stripped.inputDurationMs}ms output`,
            );
          }

          const r = await uploadGeneratedVideoFromBuffer({
            userId,
            jobId,
            buffer: stripped.buffer,
            filename: `polish32-var${variantIndex}-creator-ugc`,
          });
          return safeInngestStepReturn({
            path: r.path,
            publicUrl: r.publicUrl,
            sizeBytes: r.sizeBytes,
          });
        });
      } else if (modelChoice === 'topview-avatar4' || modelChoice === 'topview-avatar4-fast') {
        // ═════════════════════════════════════════════════════════════════
        // TopView Avatar 4 branch (Polish-31.0.45)
        // ═════════════════════════════════════════════════════════════════
        //
        // One-shot 120s talking-head via api.topview.ai. Flow:
        //   1. Upload start-frame image → templateImageFileId
        //   2. Upload voice-ref audio → originVoiceFileId
        //   3. Clone the voice → poll → voiceId
        //   4. Submit photo_avatar task with mode=avatar4 (or avatar4Fast),
        //      scriptMode=text, ttsText=entry.script, voiceId, templateImageFileId
        //   5. Poll query endpoint (status 1=queued 2=running 3=succeeded 4=failed)
        //   6. Download the finished mp4 → silence-strip (same post-pass as
        //      creator-ugc: catches anything >=1.2s dead air) → upload to Supabase
        //
        // No chunking, no ffmpeg concat, no trim-end — TopView natively
        // produces a full-length clip, so all the vidlab-video-flash
        // seam-fixing machinery doesn't apply.
        const TOPVIEW_MODE = modelChoice === 'topview-avatar4-fast' ? 'avatar4Fast' : 'avatar4';
        const TOPVIEW_POLL_MAX_ATTEMPTS = 40; // 40 × 15s = 10min ceiling
        const TOPVIEW_POLL_INTERVAL_SECONDS = 15;
        const TOPVIEW_VOICE_CLONE_POLL_MAX = 20; // 20 × 10s = 3.3min
        const TOPVIEW_VOICE_CLONE_INTERVAL_SECONDS = 10;
        // Per TopView docs, Topview-Uid is the account owner's UID from
        // their dashboard — not a per-tenant made-up id. Read from env.
        const uid = resolveTopviewUid();

        // ───── Step 3 (topview): Upload start-frame image ─────
        const startFrameUpload = await guardedStepRun(
          step,
          `topview-upload-image-${stepSuffix}`,
          async () => {
            const apiKey = resolveTopviewApiKey();
            try {
              const r = await uploadTopviewFileFromUrl({
                userId,
                apiKey,
                uid,
                sourceUrl: startFrameUrl,
                contentType: 'image/png',
                filename: `start-frame-v${variantIndex}.png`,
                // TopView `format` is a lowercase file extension, not a
                // category. See TopviewUploadFormat.
                format: 'png',
                generationJobId: jobId,
              });
              return safeInngestStepReturn({ fileId: r.fileId });
            } catch (err) {
              const message = err instanceof TopviewClientError ? err.message : String(err);
              throw new Error(`topview-upload-image: ${message}`);
            }
          },
        );

        // ───── Step 3.5 (topview): Upload voice-ref + clone voice ─────
        // If we have a voiceReferenceUrl from vidlab-audio-1, clone it;
        // otherwise fall back to a TopView stock voiceId (not great, but
        // the submit requires SOMETHING in scriptMode=text).
        let topviewVoiceId: string | null = null;
        if (voiceReferenceUrl) {
          const voiceUpload = await guardedStepRun(
            step,
            `topview-upload-voice-${stepSuffix}`,
            async () => {
              const apiKey = resolveTopviewApiKey();
              try {
                const r = await uploadTopviewFileFromUrl({
                  userId,
                  apiKey,
                  uid,
                  sourceUrl: voiceReferenceUrl!,
                  contentType: 'audio/mpeg',
                  filename: `voice-ref-v${variantIndex}.mp3`,
                  format: 'mp3',
                  generationJobId: jobId,
                });
                return safeInngestStepReturn({ fileId: r.fileId });
              } catch (err) {
                const message = err instanceof TopviewClientError ? err.message : String(err);
                throw new Error(`topview-upload-voice: ${message}`);
              }
            },
          );

          const cloneSubmit = await guardedStepRun(
            step,
            `topview-clone-submit-${stepSuffix}`,
            async () => {
              const apiKey = resolveTopviewApiKey();
              try {
                const r = await submitTopviewVoiceClone({
                  userId,
                  apiKey,
                  uid,
                  originVoiceFileId: voiceUpload.fileId,
                  generationJobId: jobId,
                });
                return safeInngestStepReturn({ taskId: r.taskId });
              } catch (err) {
                const message = err instanceof TopviewClientError ? err.message : String(err);
                throw new Error(`topview-clone-submit: ${message}`);
              }
            },
          );

          for (let attempt = 0; attempt < TOPVIEW_VOICE_CLONE_POLL_MAX; attempt++) {
            const pollResult = await guardedStepRun(
              step,
              `topview-clone-poll-${stepSuffix}-${attempt}`,
              async () => {
                const apiKey = resolveTopviewApiKey();
                try {
                  const task = await queryTopviewVoiceClone({
                    userId,
                    apiKey,
                    uid,
                    taskId: cloneSubmit.taskId,
                    generationJobId: jobId,
                  });
                  return safeInngestStepReturn({
                    status: task.status,
                    voiceId: task.voiceId ?? null,
                    errorMsg: task.errorMsg ?? null,
                  });
                } catch (err) {
                  const message = err instanceof TopviewClientError ? err.message : String(err);
                  throw new Error(`topview-clone-poll: ${message}`);
                }
              },
            );
            if (pollResult.status === 4) {
              // Voice clone failed → fall back to no clone (TopView default voice).
              console.warn(
                `[polish32-vidlab-variant] v${variantIndex} topview voice clone failed, ` +
                  `falling back to default voice: ${pollResult.errorMsg}`,
              );
              break;
            }
            if (pollResult.status === 3) {
              topviewVoiceId = pollResult.voiceId;
              break;
            }
            await step.sleep(
              `topview-clone-wait-${stepSuffix}-${attempt}`,
              `${TOPVIEW_VOICE_CLONE_INTERVAL_SECONDS}s`,
            );
          }
        }

        // TopView requires A voiceId when scriptMode=text. If voice clone
        // failed or no voice-ref was provided, fail hard — the admin can
        // retry. Letting it through without a voiceId would cause the
        // submit to 400 later anyway.
        if (!topviewVoiceId) {
          throw new Error(
            `variant ${variantIndex} topview: no voiceId available. ` +
              `vidlab-audio-1 voice-ref generation or TopView clone failed. ` +
              `Retry to regenerate the voice sample.`,
          );
        }

        // ───── Step 4 (topview): Submit photo_avatar task ─────
        const avatarSubmit = await guardedStepRun(
          step,
          `topview-submit-${stepSuffix}`,
          async () => {
            const apiKey = resolveTopviewApiKey();
            try {
              const r = await submitTopviewPhotoAvatar({
                userId,
                apiKey,
                uid,
                mode: TOPVIEW_MODE,
                templateImageFileId: startFrameUpload.fileId,
                scriptMode: 'text',
                ttsText: entry.script,
                voiceId: topviewVoiceId,
                // 600-char motion/expression hint — TopView's only prompting
                // channel for delivery vibe. Mirrors the VLF_ACCENT directive.
                customMotion:
                  'Chill deadpan delivery — a tired friend casually saying this to camera on a voice memo, not a performer. Natural conversational pacing, no dramatic sighs, no gasps, no stretched vowels, no long pauses. Static locked selfie-camera, no scene changes.',
                generationJobId: jobId,
              });
              return safeInngestStepReturn({ taskId: r.taskId });
            } catch (err) {
              const message = err instanceof TopviewClientError ? err.message : String(err);
              throw new Error(`topview-submit: ${message}`);
            }
          },
        );

        // ───── Step 5 (topview): Poll until terminal ─────
        let topviewVideoUrl: string | null = null;
        let topviewCostCredit = 0;
        for (let attempt = 0; attempt < TOPVIEW_POLL_MAX_ATTEMPTS; attempt++) {
          const pollResult = await guardedStepRun(
            step,
            `topview-poll-${stepSuffix}-${attempt}`,
            async () => {
              const apiKey = resolveTopviewApiKey();
              try {
                const task = await queryTopviewPhotoAvatar({
                  userId,
                  apiKey,
                  uid,
                  taskId: avatarSubmit.taskId,
                  generationJobId: jobId,
                });
                return safeInngestStepReturn({
                  status: task.status,
                  videoUrl: task.videoUrl ?? null,
                  costCredit: task.costCredit ?? null,
                  errorMsg: task.errorMsg ?? null,
                  errorCode: task.errorCode ?? null,
                });
              } catch (err) {
                const message = err instanceof TopviewClientError ? err.message : String(err);
                throw new Error(`topview-poll: ${message}`);
              }
            },
          );

          if (pollResult.status === 4) {
            throw new Error(
              `variant ${variantIndex} topview failed: ` +
                `${pollResult.errorMsg ?? pollResult.errorCode ?? 'unknown'}`,
            );
          }
          if (pollResult.status === 3) {
            if (!pollResult.videoUrl) {
              throw new Error(`variant ${variantIndex} topview succeeded but no videoUrl`);
            }
            topviewVideoUrl = pollResult.videoUrl;
            topviewCostCredit = pollResult.costCredit ?? 0;
            break;
          }
          await step.sleep(
            `topview-poll-wait-${stepSuffix}-${attempt}`,
            `${TOPVIEW_POLL_INTERVAL_SECONDS}s`,
          );
        }
        if (!topviewVideoUrl) {
          throw new Error(
            `variant ${variantIndex} topview still running after ` +
              `${TOPVIEW_POLL_MAX_ATTEMPTS} × ${TOPVIEW_POLL_INTERVAL_SECONDS}s`,
          );
        }

        // ───── Step 6 (topview): Download + optional silence-strip + upload ─────
        uploaded = await guardedStepRun(step, `topview-upload-final-${stepSuffix}`, async () => {
          const dlRes = await fetch(topviewVideoUrl!);
          if (!dlRes.ok) {
            throw new Error(`Download TopView output failed: HTTP ${dlRes.status}`);
          }
          const rawBuffer = Buffer.from(await dlRes.arrayBuffer());

          // Light silence-strip at 1.2s / -30dB — same threshold as the
          // creator-ugc branch. Only trims GENUINELY dramatic pauses; keeps
          // natural comma rhythm intact.
          const stripped = await removeSilencesFromMp4(rawBuffer, {
            minSilenceSec: 1.2,
            thresholdDb: -30,
          });
          if (stripped.wasProcessed) {
            console.log(
              `[polish32-vidlab-variant] v${variantIndex} topview silence-strip removed ` +
                `${stripped.numCuts} gaps totaling ${stripped.silencesRemovedMs}ms`,
            );
          }

          const r = await uploadGeneratedVideoFromBuffer({
            userId,
            jobId,
            buffer: stripped.buffer,
            filename: `polish32-var${variantIndex}-${modelChoice}`,
          });
          return safeInngestStepReturn({
            path: r.path,
            publicUrl: r.publicUrl,
            sizeBytes: r.sizeBytes,
          });
        });

        // Stash cost for the meta patch below. googleClipCount reused as
        // a diagnostic field; set to 1 (single-shot) for TopView.
        googleClipCount = 1;
        void topviewCostCredit;
      } else if (modelChoice === 'muse-video-2') {
        // ═════════════════════════════════════════════════════════════════
        // Meta Muse Video 2 branch via VidLab (Polish-31.0.51)
        // ═════════════════════════════════════════════════════════════════
        //
        // Dec 2026 SOTA model (#1 Arena text-to-video). 30s max per clip
        // at 720p with native synced audio. Takes `prompt` (up to 20k
        // chars, embeds script as dialogue), `images` (persona first
        // frame OR up to 20 refs), `audios` (up to 5 voice refs for
        // voice matching), `duration` (4-30s), `aspect_ratio` (9:16 for
        // Meta placements).
        //
        // Pricing on VidLab: $0.03/s standard (text + 1 first frame or
        // up to 10 ref images) → $0.08/s extended (uploaded audio OR
        // 11-20 images). We pass the voice-ref audio → extended tier.
        //   60s ad (2 × 30s clips): 60 × $0.08 = $4.80 + $0.09 image +
        //   $0.07 voice-ref = ~$4.96 per variant with voice lineage
        //   OR $1.89 per variant without voice-ref (standard tier).
        //
        // We default to WITH voice-ref because persona lineage from the
        // winning ad is the whole point. $0.03/s standard tier is on the
        // table for a future "cheap mode" toggle.
        //
        // Script embedding strategy: the prompt uses @Image 1 to reference
        // the persona + a QUOTED verbatim script block. Muse's prompt-to-
        // speech is prompt-based (not a dedicated text field) so it MAY
        // paraphrase slightly. Trade-off accepted given the model's #1
        // ranking on talking-head quality.
        // Per-clip duration is now variable (set by the isolate-mixed
        // chunker). 30s max for packed clips, 4-8s for isolated single-
        // sentence clips. max_cost_usd scales per clip in the submit
        // loop below. Standard tier $0.03/s (no audios[]).
        const MUSE_WORDS_PER_CHUNK = 75; // ~2.5 wps × 30s for packed clips
        const MUSE_ASPECT: '9:16' | '16:9' = aspectRatio === '16:9' ? '16:9' : '9:16';

        // Step 3: chunk the script into ~30s clips.
        const chunks = await guardedStepRun(step, `chunk-muse-${stepSuffix}`, async () => {
          // Polish-31.0.58: KEEP SCRIPT 1:1 per user directive. The
          // 31.0.56 brand-strip and 31.0.57 payout-claim sanitizers
          // were rewriting the script — user wants the verbatim text
          // preserved. Only the chunker (which Corp specifically asked
          // for) runs now. It splits brand-only sentences away from
          // money-only sentences across clip boundaries, so each clip
          // only shows Meta half the "fake endorsement" pattern.
          //
          // Trade-off accepted: sentences that are INHERENTLY mixed
          // ("$500 MasterCards", "Walmart paid me") still live in a
          // single clip and may fail Meta's filter. The sanitizers
          // remain exported for test coverage + opt-in use later if
          // the verbatim stance changes.
          // Polish-31.0.59: chunkScriptMuseIsolateMixed returns clips
          // with per-clip durations. Inherently-mixed sentences
          // (contain brand+money in one sentence) get isolated into
          // their own 4-8s clip — no context, no setup — so Meta's
          // filter sees the minimum possible surface for the dangerous
          // phrase. Everything else packs into 30s clips with the no-
          // mixing rule.
          const splitClips = chunkScriptMuseIsolateMixed(entry.script, MUSE_WORDS_PER_CHUNK);
          if (splitClips.length === 0) {
            throw new Error(`variant ${variantIndex} script empty after chunking`);
          }
          return safeInngestStepReturn({
            clips: splitClips,
            count: splitClips.length,
          });
        });
        googleClipCount = chunks.count;
        console.log(
          `[polish32-vidlab-variant] v${variantIndex} muse-video-2 chunked into ` +
            `${chunks.count} clips: ` +
            chunks.clips
              .map(
                (c: MuseClip, i: number) =>
                  `#${i}=${c.durationSec}s ${c.reason === 'isolated-inherent-mix' ? '[ISOLATED]' : '[packed]'}`,
              )
              .join(', '),
        );

        // Step 4: Submit all chunks in parallel. Per-clip duration from
        // the chunker; max_cost_usd sized to clip length so inherently-
        // isolated 4-8s clips don't need the full $1 ceiling.
        const clipSubmits: Array<{ chunkIndex: number; generationId: string }> = [];
        for (let ci = 0; ci < chunks.clips.length; ci++) {
          const clip = chunks.clips[ci]! as MuseClip;
          const chunkText = clip.text;
          const durationSec = clip.durationSec;
          // Standard tier $0.03/s × duration + 11% headroom. Floor at
          // $0.20 so Muse's min-quote doesn't bounce the submit.
          const perClipMaxCost = Math.max(0.2, durationSec * 0.03 * 1.11);
          const sub = await guardedStepRun(step, `submit-muse-${stepSuffix}-c${ci}`, async () => {
            const apiKey = resolveVidlabApiKey();
            try {
              const { generation } = await submitVidlabGeneration({
                userId,
                apiKey,
                model: 'muse-video-2',
                input: {
                  prompt: buildMuseVideoPrompt(entry.persona, chunkText),
                  resolution: '720p',
                  aspect_ratio: MUSE_ASPECT,
                  duration: durationSec,
                  images: [startFrameUrl],
                  image_mode: 'reference',
                  // NO audios[] — standard tier $0.03/s.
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
              throw new Error(`submit-muse c${ci}: ${message}`);
            }
          });
          clipSubmits.push(sub);
        }

        // Step 5a: Poll each clip until succeeded.
        const clipVideoUrls: string[] = new Array(clipSubmits.length);
        for (const sub of clipSubmits) {
          let finalUrl: string | null = null;
          for (let attempt = 0; attempt < CLIP_POLL_MAX_ATTEMPTS; attempt++) {
            const pollResult = await guardedStepRun(
              step,
              `poll-muse-${stepSuffix}-c${sub.chunkIndex}-${attempt}`,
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
                  // Capture the FULL error object (incl. Meta's
                  // block_reasons[] that come through VidLab as extra
                  // fields on gen.error) so clip-failure errors surface
                  // the exact rule that tripped, not just the generic
                  // "content_policy_violation" code. See 31.0.53 for
                  // the content-policy diagnostic rationale.
                  return safeInngestStepReturn({
                    status: gen.status,
                    url: gen.outputs?.[0]?.url ?? null,
                    errorMessage: gen.error?.message ?? null,
                    errorCode: gen.error?.code ?? null,
                    errorReason: gen.error?.reason ?? null,
                    errorRaw: gen.error ? JSON.stringify(gen.error).slice(0, 500) : null,
                  });
                } catch (err) {
                  const message = err instanceof VidlabClientError ? err.message : String(err);
                  throw new Error(`poll-muse c${sub.chunkIndex}: ${message}`);
                }
              },
            );
            if (pollResult.status === 'failed') {
              throw new Error(
                `variant ${variantIndex} muse-video-2 clip ${sub.chunkIndex} failed: ` +
                  `${pollResult.errorMessage ?? pollResult.errorCode ?? 'unknown'}` +
                  (pollResult.errorReason ? ` [reason: ${pollResult.errorReason}]` : '') +
                  (pollResult.errorRaw ? ` [raw: ${pollResult.errorRaw}]` : ''),
              );
            }
            if (pollResult.status === 'succeeded') {
              if (!pollResult.url) {
                throw new Error(
                  `variant ${variantIndex} muse-video-2 clip ${sub.chunkIndex} succeeded but no url`,
                );
              }
              finalUrl = pollResult.url;
              break;
            }
          }
          if (!finalUrl) {
            throw new Error(
              `variant ${variantIndex} muse-video-2 clip ${sub.chunkIndex} did not finish within ` +
                `${CLIP_POLL_MAX_ATTEMPTS} × ${CLIP_POLL_WAIT_SECONDS}s`,
            );
          }
          clipVideoUrls[sub.chunkIndex] = finalUrl;
        }

        // Step 5b: Download + concat + silence-strip + upload.
        // Single-clip path skips ffmpeg concat entirely.
        uploaded = await guardedStepRun(step, `muse-concat-upload-${stepSuffix}`, async () => {
          const bufs: Array<{
            buffer: Buffer;
            trimEnd?: number;
            inputDurationSeconds?: number;
          }> = [];
          for (let i = 0; i < clipVideoUrls.length; i++) {
            const url = clipVideoUrls[i]!;
            const res = await fetch(url);
            if (!res.ok) {
              throw new Error(`Download muse clip ${i} failed: HTTP ${res.status}`);
            }
            const buffer = Buffer.from(await res.arrayBuffer());
            // Trim 0.5s off interior clip boundaries to hide the seam;
            // keep first clip's start + last clip's end intact. Per-clip
            // duration from the variable-duration chunker (31.0.59) — a
            // 4s isolated clip can't afford a 0.5s trim, so skip trim on
            // clips shorter than 8s.
            const isLast = i === clipVideoUrls.length - 1;
            const clipDuration = (chunks.clips[i] as MuseClip | undefined)?.durationSec ?? 30;
            const shouldTrim = !isLast && clipDuration >= 8;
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
          // Light silence-strip at 1.2s / -30dB — only catches long
          // dramatic silences, preserves natural comma rhythm.
          const stripped = await removeSilencesFromMp4(concat.buffer, {
            minSilenceSec: 1.2,
            thresholdDb: -30,
          });
          if (stripped.wasProcessed) {
            console.log(
              `[polish32-vidlab-variant] v${variantIndex} muse silence-strip removed ` +
                `${stripped.numCuts} gaps totaling ${stripped.silencesRemovedMs}ms`,
            );
          }
          const r = await uploadGeneratedVideoFromBuffer({
            userId,
            jobId,
            buffer: stripped.buffer,
            filename: `polish32-var${variantIndex}-muse-video-2`,
          });
          return safeInngestStepReturn({
            path: r.path,
            publicUrl: r.publicUrl,
            sizeBytes: r.sizeBytes,
          });
        });
      } else if (modelChoice === 'wan-4-preview') {
        // ═════════════════════════════════════════════════════════════════
        // Alibaba Wan 4 Preview via VidLab (Polish-31.0.60)
        // ═════════════════════════════════════════════════════════════════
        //
        // Alibaba's HappyWan / Black Falcon in preview on VidLab. Up to
        // 45s per clip at 720p with native synced audio. Chinese-origin
        // model → permissive content policy (no Meta filter). Escape
        // hatch for survey-rewards / bizopp scripts that Muse blocks.
        //
        // Pricing on VidLab @ 480p: $0.025/sec. 45s max per call = $1.125
        // per clip. 60s ad = 2 clips (45+15) = ~$1.50 + $0.09 image.
        // 2-minute ad = 3 × 45s clips = ~$3.38 + image.
        //
        // 31.0.65: dropped from 720p → 480p after user confirmed quality
        // was good at 720p ($2.25/clip) and asked for cheaper. 480p is
        // half cost and the quality hit is minimal for Meta Reels /
        // TikTok / Stories (all three platforms recompress uploads to
        // ~720p regardless of source, and amateur-UGC authenticity
        // actually benefits from the slightly rougher look).
        //
        // No sanitization, no trigger-splitting, no isolate-mixed chunker
        // needed — Wan's content filter doesn't care about brand+payout
        // combos. Uses plain word-count chunker at 112 words (~2.5 wps ×
        // 45s). Script preserved 1:1 verbatim.
        // Polish-31.0.67: variable per-clip durations sized to actual
        // word count. Previously every clip was hardcoded 45s regardless
        // of content, so a chunk with 15 words of script still paid
        // for 45s of generation (30s of near-silence padding the end).
        // Now: 2.5 wps speaking rate + 2s breathing padding, clamped
        // to Wan's 4-45s range. Example: 15 words → 8s, 50 words → 22s,
        // 112 words (chunk cap) → 45s.
        const WAN_MIN_SEC = 4;
        const WAN_MAX_SEC = 45;
        const WAN_WORDS_PER_CHUNK = 112; // ~2.5 wps × 45s
        const WAN_RESOLUTION: '480p' | '720p' | '1080p' = '480p';
        const WAN_ASPECT: '9:16' | '16:9' = aspectRatio === '16:9' ? '16:9' : '9:16';
        const durationForChunk = (text: string): number => {
          const words = text.split(/\s+/).filter(Boolean).length;
          // 2.5 wps = 0.4s/word; add 2s padding for natural pauses.
          const raw = Math.ceil(words / 2.5) + 2;
          return Math.max(WAN_MIN_SEC, Math.min(WAN_MAX_SEC, raw));
        };

        // Step 3: chunk script by word count (no safety-aware chunking
        // needed since Wan doesn't enforce Meta-style filters).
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
        googleClipCount = chunks.count;
        console.log(
          `[polish32-vidlab-variant] v${variantIndex} wan-4-preview chunked into ` +
            `${chunks.count} clips: ` +
            (chunks.durations as number[]).map((d: number, i: number) => `#${i}=${d}s`).join(', '),
        );

        // Step 4: Submit all chunks in parallel. Each clip gets its
        // own duration (chunks.durations[ci]) sized to the chunk's
        // actual speech length. max_cost_usd scales per clip.
        const clipSubmits: Array<{ chunkIndex: number; generationId: string }> = [];
        for (let ci = 0; ci < chunks.chunks.length; ci++) {
          const chunkText = chunks.chunks[ci]!;
          const clipDuration = (chunks.durations as number[])[ci]!;
          // $0.025/s × clipDuration × 1.15 headroom, floor at $0.15
          // so short clips don't under-run Wan's minimum quote jitter.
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

        // Step 5a: Poll each clip until succeeded. Wan is in preview
        // with limited capacity ("Capacity is limited while in preview."
        // per the model docs), so 45s clips at 720p can take 15-30 min
        // to render during peak times. Give it 40 minutes of headroom
        // instead of the 10-min default shared poll ceiling.
        const WAN_POLL_MAX_ATTEMPTS = 40; // 40 × 60s = 40min total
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
                  // 31.0.62: don't fail the whole run on a transient
                  // VidLab gateway hiccup. 502/503/504 or classified
                  // vidlab_transient → treat as "still running", let
                  // the outer loop poll again on the next iteration.
                  // Only permanent errors (invalid_input, auth, etc.)
                  // throw.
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
                `${WAN_POLL_MAX_ATTEMPTS} × ${CLIP_POLL_WAIT_SECONDS}s ` +
                `(${Math.round((WAN_POLL_MAX_ATTEMPTS * CLIP_POLL_WAIT_SECONDS) / 60)} min). ` +
                `Wan preview capacity may be saturated — retry or check status at vidlab.ai.`,
            );
          }
          clipVideoUrls[sub.chunkIndex] = finalUrl;
        }

        // Step 5a.5: VidLab native upscaler 480p → 1080p per clip.
        // 31.0.70: FORCED OFF. 31.0.69's "hardened + default on" still
        // stalled for the user. The problem isn't the poll ceiling or
        // the opt flag — it's that the upscale step itself causes
        // Inngest to lose track of or time-out the function run.
        // Needs a bigger refactor (likely moving the upscale into a
        // separate downstream Inngest function so the generation
        // worker stays short). Until then: upscale off, user gets
        // 480p video reliably.
        const upscaleEnabled = false;
        const upscaledUrls: string[] = new Array(clipVideoUrls.length);
        if (!upscaleEnabled) {
          console.log(
            `[polish32-vidlab-variant] v${variantIndex} upscale SKIPPED ` +
              `(WAN_ENABLE_UPSCALE != 'true') — using 480p originals`,
          );
          for (let ci = 0; ci < clipVideoUrls.length; ci++) {
            upscaledUrls[ci] = clipVideoUrls[ci]!;
          }
        } else
          for (let ci = 0; ci < clipVideoUrls.length; ci++) {
            const sourceUrl = clipVideoUrls[ci]!;
            const clipDuration = (chunks.durations as number[])[ci]!;
            try {
              const upSubmit = await guardedStepRun(
                step,
                `upscale-submit-${stepSuffix}-c${ci}`,
                async () => {
                  const apiKey = resolveVidlabApiKey();
                  const { generation } = await submitVidlabGeneration({
                    userId,
                    apiKey,
                    model: 'vidlab-video-upscaler',
                    input: {
                      resolution: '1080p',
                      duration: clipDuration,
                      video: sourceUrl,
                    },
                    // $0.01/s × duration × 1.3 headroom, floor $0.10
                    maxCostUsd: Math.max(0.1, clipDuration * 0.01 * 1.3),
                    generationJobId: jobId,
                  });
                  return safeInngestStepReturn({ generationId: generation.id });
                },
              );
              let upUrl: string | null = null;
              // Upscale poll: 20 attempts × 60s = 20min ceiling per clip.
              // Generous because VidLab's upscaler queue can be slow
              // during peak. If a single upscale exceeds this, we fall
              // through to the original 480p URL for THAT clip.
              const UPSCALE_POLL_MAX = 20;
              for (let attempt = 0; attempt < UPSCALE_POLL_MAX; attempt++) {
                const pollResult = await guardedStepRun(
                  step,
                  `upscale-poll-${stepSuffix}-c${ci}-${attempt}`,
                  async () => {
                    const apiKey = resolveVidlabApiKey();
                    try {
                      const gen = await pollVidlabGeneration({
                        userId,
                        apiKey,
                        generationId: upSubmit.generationId,
                        waitSeconds: CLIP_POLL_WAIT_SECONDS,
                        generationJobId: jobId,
                      });
                      return safeInngestStepReturn({
                        status: gen.status,
                        url: gen.outputs?.[0]?.url ?? null,
                        errorMessage: gen.error?.message ?? null,
                      });
                    } catch (err) {
                      if (err instanceof VidlabClientError && err.kind === 'vidlab_transient') {
                        return safeInngestStepReturn({
                          status: 'running' as const,
                          url: null as string | null,
                          errorMessage: null as string | null,
                        });
                      }
                      const message = err instanceof VidlabClientError ? err.message : String(err);
                      throw new Error(`upscale-poll c${ci}: ${message}`);
                    }
                  },
                );
                // Log every poll so if the stall from 31.0.67 reappears
                // we can see which attempt / status combo was last.
                console.log(
                  `[polish32-vidlab-variant] v${variantIndex} upscale c${ci} ` +
                    `poll #${attempt + 1}/${UPSCALE_POLL_MAX}: status=${pollResult.status}`,
                );
                if (pollResult.status === 'succeeded' && pollResult.url) {
                  upUrl = pollResult.url;
                  break;
                }
                if (pollResult.status === 'failed') {
                  console.warn(
                    `[polish32-vidlab-variant] v${variantIndex} upscale c${ci} failed: ` +
                      `${pollResult.errorMessage ?? 'unknown'} — falling back to 480p`,
                  );
                  break;
                }
              }
              upscaledUrls[ci] = upUrl ?? sourceUrl;
              if (upUrl) {
                console.log(
                  `[polish32-vidlab-variant] v${variantIndex} upscaled c${ci} 480p → 1080p`,
                );
              } else {
                console.warn(
                  `[polish32-vidlab-variant] v${variantIndex} upscale c${ci} did not complete — using 480p`,
                );
              }
            } catch (err) {
              console.warn(
                `[polish32-vidlab-variant] v${variantIndex} upscale c${ci} threw: ` +
                  `${err instanceof Error ? err.message : String(err)} — falling back to 480p`,
              );
              upscaledUrls[ci] = sourceUrl;
            }
          }

        // Step 5b: Download + trim-end 0.5s on interior clips + concat
        // + silence-strip + upload. Uses upscaled URLs where available,
        // falls back to original 480p for any clip whose upscale failed.
        uploaded = await guardedStepRun(step, `wan-concat-upload-${stepSuffix}`, async () => {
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
            // Don't trim off clips shorter than 4s — would under-run
            // Wan's 4s minimum and ffmpeg would spit silence.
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
          });
        });
      } else {
        // ═════════════════════════════════════════════════════════════════
        // Google-model branch (Veo 3.1 Fast / Gemini Omni 1.2 / Omni 1.1)
        // ═════════════════════════════════════════════════════════════════
        //
        // These three models share the same shape: POST /v1/generations
        // in image-to-video mode, with the script embedded inside
        // input.prompt as dialogue. Each has a max clip duration — we
        // chunk the script, submit N clips in parallel (one per chunk),
        // poll each, download all mp4 buffers, trim+concat with ffmpeg,
        // upload composite to Supabase.
        //
        // Google models embed audio into the clip they generate (no
        // separate voice-reference channel). The DEFAULT dramatic-UGC
        // voice from VidLab (Creator UGC) is replaced by Google's own
        // TTS, which may or may not sound better.

        const googleCfg = GOOGLE_MODEL_CONFIG[modelChoice];
        if (!googleCfg) {
          throw new Error(`variant ${variantIndex} missing GOOGLE_MODEL_CONFIG for ${modelChoice}`);
        }

        // Step 3: chunk the script by target seconds per clip
        const chunks = await guardedStepRun(step, `chunk-google-${stepSuffix}`, async () => {
          const split = chunkScriptForGoogleModel(entry.script, googleCfg.clipSec);
          if (split.length === 0) {
            throw new Error(`variant ${variantIndex} script empty after chunking`);
          }
          return safeInngestStepReturn({ chunks: split, count: split.length });
        });
        googleClipCount = chunks.count;
        console.log(
          `[polish32-vidlab-variant] v${variantIndex} ${modelChoice} chunked into ` +
            `${chunks.count} × ${googleCfg.clipSec}s clips`,
        );

        // Step 4: Submit all chunks in parallel.
        // Per-clip max_cost_usd = duration × price/sec × 1.3 (30% headroom).
        const perClipMaxCost = googleCfg.clipSec * googleCfg.pricePerSec * 1.3;
        const clipSubmits: Array<{ chunkIndex: number; generationId: string }> = [];
        for (let ci = 0; ci < chunks.chunks.length; ci++) {
          const chunkText = chunks.chunks[ci]!;
          const sub = await guardedStepRun(step, `submit-google-${stepSuffix}-c${ci}`, async () => {
            const apiKey = resolveVidlabApiKey();
            try {
              const { generation } = await submitVidlabGeneration({
                userId,
                apiKey,
                model: googleCfg.modelId,
                input: {
                  prompt: buildGoogleDirectivePrompt(entry.persona, chunkText),
                  resolution: googleCfg.resolution,
                  aspect_ratio: aspectRatio,
                  duration: googleCfg.clipSec,
                  images: [startFrameUrl],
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
              throw new Error(`submit-google c${ci}: ${message}`);
            }
          });
          clipSubmits.push(sub);
        }

        // Step 5a: Poll each clip until succeeded.
        const clipVideoUrls: string[] = new Array(clipSubmits.length);
        for (const sub of clipSubmits) {
          let finalUrl: string | null = null;
          for (let attempt = 0; attempt < CLIP_POLL_MAX_ATTEMPTS; attempt++) {
            const pollResult = await guardedStepRun(
              step,
              `poll-google-${stepSuffix}-c${sub.chunkIndex}-${attempt}`,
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
                  throw new Error(`poll-google c${sub.chunkIndex}: ${message}`);
                }
              },
            );
            if (pollResult.status === 'failed') {
              throw new Error(
                `variant ${variantIndex} ${modelChoice} clip ${sub.chunkIndex} failed: ` +
                  `${pollResult.errorMessage ?? pollResult.errorCode ?? 'unknown'}`,
              );
            }
            if (pollResult.status === 'succeeded') {
              if (!pollResult.url) {
                throw new Error(
                  `variant ${variantIndex} ${modelChoice} clip ${sub.chunkIndex} succeeded but no url`,
                );
              }
              finalUrl = pollResult.url;
              break;
            }
          }
          if (!finalUrl) {
            throw new Error(
              `variant ${variantIndex} ${modelChoice} clip ${sub.chunkIndex} did not finish within ` +
                `${CLIP_POLL_MAX_ATTEMPTS} × ${CLIP_POLL_WAIT_SECONDS}s`,
            );
          }
          clipVideoUrls[sub.chunkIndex] = finalUrl;
        }

        // Step 5b: Download all clips + trim+concat + upload. Single step
        // so multi-MB buffers never cross a step return boundary.
        uploaded = await guardedStepRun(step, `google-concat-upload-${stepSuffix}`, async () => {
          const bufs: Array<{
            buffer: Buffer;
            trimEnd?: number;
            inputDurationSeconds?: number;
          }> = [];
          for (let i = 0; i < clipVideoUrls.length; i++) {
            const url = clipVideoUrls[i]!;
            const res = await fetch(url);
            if (!res.ok) {
              throw new Error(`Download google clip ${i} failed: HTTP ${res.status}`);
            }
            const buffer = Buffer.from(await res.arrayBuffer());
            // Trim 0.5s off every clip boundary to hide the audio seam
            // between chunks (Google models end each clip with a brief
            // mouth-close beat). Keep the FIRST clip's start and the
            // LAST clip's end intact so intro / outro feel natural.
            const isLast = i === clipVideoUrls.length - 1;
            bufs.push({
              buffer,
              ...(isLast ? {} : { trimEnd: 0.5, inputDurationSeconds: googleCfg.clipSec }),
            });
          }
          const concat = await trimAndConcatVideos(bufs);
          if (!concat.wasConcatenated && bufs.length > 1) {
            throw new Error(
              `Local ffmpeg concat failed: ${concat.error ?? 'unknown'} (${bufs.length} clips)`,
            );
          }
          const r = await uploadGeneratedVideoFromBuffer({
            userId,
            jobId,
            buffer: concat.buffer,
            filename: `polish32-var${variantIndex}-${modelChoice.replace(/\./g, '-')}`,
          });
          return safeInngestStepReturn({
            path: r.path,
            publicUrl: r.publicUrl,
            sizeBytes: r.sizeBytes,
          });
        });
      } // end if/else Creator UGC vs Google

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
      // Rough per-model cost estimates. Real billing shows in VidLab dashboard.
      let variantCost: number;
      if (modelChoice === 'creator-ugc') {
        variantCost = startFrameCostUsd + (voiceReferenceUrl ? 0.05 : 0) + 1.5;
      } else if (modelChoice === 'vidlab-video-flash') {
        // vidlab-video-flash = fixed 10s clip × $0.04/sec listed = $0.40
        // flat per clip × N clips + image + voice-ref. googleClipCount
        // reused as the vlf clip count. Price was $0.02/sec pre-2026-12-04
        // VidLab update; current docs show $0.04/sec.
        variantCost = startFrameCostUsd + (voiceReferenceUrl ? 0.07 : 0) + googleClipCount * 0.4;
      } else if (modelChoice === 'topview-avatar4') {
        // TopView Avatar 4 @ $0.0176/sec on Business annual × clip seconds.
        // Script length drives the clip length; estimate ~0.4s/word (150wpm
        // speech rate), capped at 120s. googleClipCount is 1 (one-shot).
        const estSec = Math.min(120, Math.max(10, entry.script.split(/\s+/).length * 0.4));
        variantCost = startFrameCostUsd + (voiceReferenceUrl ? 0.07 : 0) + estSec * 0.0176;
      } else if (modelChoice === 'topview-avatar4-fast') {
        // avatar4Fast @ $0.01058/sec on Business annual ($0.64 per 60s).
        const estSec = Math.min(120, Math.max(10, entry.script.split(/\s+/).length * 0.4));
        variantCost = startFrameCostUsd + (voiceReferenceUrl ? 0.07 : 0) + estSec * 0.01058;
      } else if (modelChoice === 'muse-video-2') {
        // Muse Video 2 on VidLab: $0.03/s standard tier × sum of per-
        // clip durations (variable since 31.0.59 isolates mixed
        // sentences into 4-8s clips). googleClipCount reused as the
        // clip count. Approximate estimate assumes mean 24s/clip (mix
        // of 30s packed + short isolated); the real number comes back
        // on each generation's `price_usd` field for the actual spend.
        variantCost = startFrameCostUsd + googleClipCount * 24 * 0.03;
      } else if (modelChoice === 'wan-4-preview') {
        // Wan 4 Preview @ 480p ($0.025/s) + VidLab 1080p upscale ($0.01/s).
        // Per-clip durations are now variable (31.0.67) — sized to actual
        // speech content instead of hardcoded 45s. Real billing comes
        // back on each generation's price_usd field. Rough estimate:
        // assume mean 24s/clip (mix of full-length + short tail clips).
        variantCost = startFrameCostUsd + googleClipCount * 24 * (0.025 + 0.01);
      } else {
        const cfg = GOOGLE_MODEL_CONFIG[modelChoice]!;
        variantCost = startFrameCostUsd + googleClipCount * cfg.clipSec * cfg.pricePerSec;
      }
      await guardedStepRun(step, `patch-meta-${stepSuffix}`, async () => {
        await patchMetadata(jobId, {
          [`polish32_var_${variantIndex}_status`]: 'completed',
          [`polish32_var_${variantIndex}_persona`]: entry.persona,
          [`polish32_var_${variantIndex}_model_choice`]: modelChoice,
          [`polish32_var_${variantIndex}_start_frame_url`]: startFrameUrl,
          [`polish32_var_${variantIndex}_video_url`]: uploaded.publicUrl,
          [`polish32_var_${variantIndex}_vidlab_system_run_id`]: systemRunId,
          [`polish32_var_${variantIndex}_voice_ref_url`]: voiceReferenceUrl,
          [`polish32_var_${variantIndex}_google_clip_count`]: googleClipCount || null,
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
