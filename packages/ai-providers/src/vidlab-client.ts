/**
 * Polish-31 PIVOT: VidLab unified AI-media API client.
 *
 * VidLab (vidlab.ai) is a prepaid, single-key gateway in front of every
 * top image / video / audio model (Seedance, Veo, Kling, Gemini Omni,
 * Nano Banana, GPT Image, Grok Imagine, Suno, MiniMax Speech, …) plus
 * two of VidLab's own: `vidlab-video-flash` (VidLab 1.5, $0.02/s UGC
 * talking-head) and `ugc-image-1` ($0.09/image realistic phone-shot
 * UGC character). It replaces the 4-key BYOK wall (HeyGen Avatar IV +
 * Nano Banana + Seedance + Google Flow) that was blocking the SaaS
 * launch of the Polish-29/30 credit routes.
 *
 * Base URL: https://vidlab.ai/v1
 * Auth:     Authorization: Bearer $VIDLAB_API_KEY
 *
 * ## Submit → poll → download flow
 *
 *   POST /v1/generations              → 202 { data: { id: "gen_...", status: "queued", ... } }
 *   GET  /v1/generations/{id}?wait=60 → holds open up to 60s, returns job as it stands;
 *                                       terminal statuses are "succeeded" | "failed".
 *   GET  /v1/generations/{id}/content → 302 redirect to the first output file (download it).
 *
 * ## Pricing is prepaid
 *
 *   - Each submit reserves `price_usd` on the account balance.
 *   - A FAILED generation is CHARGED NOTHING, and `error.retryable` says
 *     whether the same request may work again. To retry, use a new
 *     Idempotency-Key.
 *   - Free quote endpoint: POST /v1/generations/quote (same body as submit,
 *     answers with `quoted_usd` / `reserved_usd`). Caller passes
 *     `max_cost_usd` on submit to never pay above the listed price.
 *
 * ## Idempotency-Key
 *
 *   Required-ish header on every POST /v1/generations. Same key → same
 *   generation returned, never charged twice. We generate a fresh UUID
 *   per submit. On transient network errors the caller SHOULD retry with
 *   the SAME key; on `error.retryable: true` generation failures the
 *   caller MUST generate a NEW key.
 *
 * ## Systems (Creator UGC and friends)
 *
 *   POST /v1/system-runs { system: "creator-ugc", prompt: "...", inputs:
 *   { script, images, aspect_ratio } }  → starts a multi-step video
 *   assembly. Unlike raw /v1/generations calls, systems:
 *     - Have no fixed price up front — they bill the balance step by step
 *       as planning / image gen / clip gen / voice-over run.
 *     - Have CHECKPOINTS at the script, frames, and first clip. Default
 *       mode is "guided" (pauses for approval); send mode: "pipeline"
 *       for fully autonomous runs.
 *     - Return a `run_id` that we poll with GET /v1/system-runs/{run_id}
 *       every 10-30s (no wait=60 analog). `made[]` fills in as each
 *       intermediate file is produced; `output.videos[0].url` is the
 *       finished piece when `status === "succeeded"`.
 *
 *   Creator UGC is the one that matters for us: it takes a whole-script
 *   input of ANY length and speaks it word-for-word, chaining clips
 *   internally (VidLab 1.5's direct 10s cap doesn't apply inside a
 *   system run).
 *
 * ## Text models
 *
 *   POST /v1/chat/completions is the OpenAI chat shape over the same
 *   key — claude-opus-5.5 / claude-fable-5.2 / gemini-4-neon. Lets us
 *   drop our Anthropic / OpenAI BYOK requirement for PSYWAR variations
 *   if we want to; or keep it and use VidLab text as a reliability
 *   fallback. See callVidlabChat().
 *
 * ## Errors
 *
 *   JSON shape: { error: { message, type, code } }. We classify into:
 *     - vidlab_invalid_input   : 400 bad body/field — caller's fault
 *     - vidlab_unauthorized    : 401 — key bad/expired
 *     - vidlab_insufficient    : 429 api_wallet_exhausted — tell user to top up
 *     - vidlab_rate_limited    : 429 rate_limited — retry after Retry-After
 *     - vidlab_content_policy  : refused by safety
 *     - vidlab_transient       : 500/502/503 — retry with same Idempotency-Key
 *     - vidlab_failed          : job ended status=failed; retryable flag in payload
 *     - vidlab_unknown         : anything else
 *
 * ## Why NOT route /v1/uploads through chokepoint
 *
 *   The chokepoint JSON.stringify's the body. The upload endpoint takes
 *   the file's RAW BYTES as the body with Content-Type set to the real
 *   media type. So we fetch() directly for uploads, matching the pattern
 *   used in heygen-video1-client.ts for its multipart asset upload.
 */

import type { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { callProvider } from './chokepoint';

export const VIDLAB_BASE_URL = 'https://vidlab.ai/v1';

/** Generous default timeouts. Generations run async — these are JUST
 * the length of each individual HTTP call. Submit should be fast
 * (<5s typical); poll uses wait=60 so it holds open ~60s; upload is
 * sized for a 50MB video push.
 */
const SUBMIT_TIMEOUT_MS = 30_000;
const POLL_TIMEOUT_MS = 70_000; // wait=60 + 10s slack
const QUOTE_TIMEOUT_MS = 15_000;
const UPLOAD_TIMEOUT_MS = 180_000;
const DOWNLOAD_TIMEOUT_MS = 180_000;
const SYSTEM_RUN_TIMEOUT_MS = 30_000;
const CHAT_TIMEOUT_MS = 300_000; // reasoning models can think for minutes

export type VidlabGenerationStatus = 'queued' | 'running' | 'succeeded' | 'failed';

export interface VidlabOutput {
  url: string;
  mime: string;
}

export interface VidlabJobError {
  code: string;
  message: string;
  retryable: boolean;
  /** Only on content_policy: 'sexual' | 'minors' | 'copyright' | 'real_person' | 'other' */
  reason?: string;
}

/**
 * Shape of the `data` field in every /v1/generations{,/{id}} response.
 * The server adds `price_usd`, timestamps, `status_url`, etc. — we
 * type the fields we actually consume downstream.
 */
export interface VidlabGeneration {
  id: string;
  object: 'generation';
  status: VidlabGenerationStatus;
  model: string;
  variant: string;
  units: number;
  price_usd: number;
  outputs: VidlabOutput[];
  error?: VidlabJobError;
  created_at: string;
  finished_at?: string;
  outputs_kept_until?: string;
}

interface VidlabGenerationResponse {
  data: VidlabGeneration;
}

/**
 * Structured error our client callers catch. Thrown on any non-ok
 * chokepoint result, with a stable `kind` for routing + the raw
 * VidLab error body for forensics.
 */
export type VidlabErrorKind =
  | 'vidlab_invalid_input'
  | 'vidlab_unauthorized'
  | 'vidlab_insufficient'
  | 'vidlab_rate_limited'
  | 'vidlab_content_policy'
  | 'vidlab_transient'
  | 'vidlab_failed'
  | 'vidlab_unknown';

export class VidlabClientError extends Error {
  readonly kind: VidlabErrorKind;
  readonly status: number;
  readonly code: string | undefined;
  readonly retryable: boolean;
  readonly raw: unknown;

  constructor(opts: {
    kind: VidlabErrorKind;
    status: number;
    message: string;
    code?: string;
    retryable?: boolean;
    raw?: unknown;
  }) {
    super(opts.message);
    this.name = 'VidlabClientError';
    this.kind = opts.kind;
    this.status = opts.status;
    this.code = opts.code;
    this.retryable = opts.retryable ?? false;
    this.raw = opts.raw;
  }
}

function classifyHttpError(status: number, rawBody: unknown): VidlabErrorKind {
  const code = extractCode(rawBody);
  if (status === 401) return 'vidlab_unauthorized';
  if (status === 429 && code === 'api_wallet_exhausted') return 'vidlab_insufficient';
  if (status === 429 && code === 'api_wallet_reconciliation_required') return 'vidlab_insufficient';
  if (status === 429) return 'vidlab_rate_limited';
  if (status === 402) return 'vidlab_insufficient';
  if (status === 403 && code === 'developer_access_forbidden') return 'vidlab_unauthorized';
  if (status === 403 && code === 'model_not_allowed') return 'vidlab_unauthorized';
  if (status === 400 || status === 422) return 'vidlab_invalid_input';
  if (status === 404) return 'vidlab_invalid_input';
  if (status === 413 || status === 415) return 'vidlab_invalid_input';
  if (status === 503) return 'vidlab_transient';
  if (status >= 500) return 'vidlab_transient';
  return 'vidlab_unknown';
}

function classifyJobFailure(err: VidlabJobError): VidlabErrorKind {
  if (err.code === 'content_policy') return 'vidlab_content_policy';
  if (err.code === 'invalid_input') return 'vidlab_invalid_input';
  if (err.code === 'reference_changed') return 'vidlab_invalid_input';
  if (err.code === 'max_cost_exceeded') return 'vidlab_insufficient';
  if (err.code === 'max_wait_exceeded') return 'vidlab_transient';
  if (err.retryable) return 'vidlab_transient';
  return 'vidlab_failed';
}

function extractCode(rawBody: unknown): string | undefined {
  if (!rawBody || typeof rawBody !== 'object') return undefined;
  const r = rawBody as Record<string, unknown>;
  const err = r.error;
  if (err && typeof err === 'object') {
    const code = (err as Record<string, unknown>).code;
    if (typeof code === 'string') return code;
  }
  return undefined;
}

function extractMessage(rawBody: unknown): string | undefined {
  if (!rawBody || typeof rawBody !== 'object') return undefined;
  const r = rawBody as Record<string, unknown>;
  const err = r.error;
  if (err && typeof err === 'object') {
    const m = (err as Record<string, unknown>).message;
    if (typeof m === 'string') return m;
  }
  return undefined;
}

export function redactVidlabApiKey(input: string): string {
  // vidlab_sk_abcdef... → vidlab_sk_...a1b2
  return input.replace(/vidlab_sk_[A-Za-z0-9_-]+/g, (match) => {
    const tail = match.slice(-4);
    return `vidlab_sk_…${tail}`;
  });
}

/**
 * Model ids VidLab lists today that we care about.
 * This enum is not exhaustive and NOT the gate — the live catalogue
 * at GET /v1/models is the gate. These are just typed constants so
 * callers get autocomplete / rename safety for the models we actually
 * dispatch to from the polish32 worker and from the admin raw-UGC page.
 */
export const VIDLAB_MODELS = {
  // VidLab 1.5: $0.02/s talking-head UGC, but direct calls are HARD CAPPED
  // at ~10s of speech / ~25 words. For longer scripts use the Creator UGC
  // SYSTEM (POST /v1/system-runs { system: 'creator-ugc' }) — that chains
  // clips internally and says the script word-for-word however long it is.
  VIDEO_FLASH: 'vidlab-video-flash',
  // $0.09/image realistic phone-shot UGC. Three modes: from text, with
  // reference images (`extra.image_roles: ["person", "product"]`), or
  // edit mode (`extra.mode: "edit"` with your own photo first in `images`).
  UGC_IMAGE: 'ugc-image-1',
  // ByteDance Seedance 2.5 Flash — talking-head + multi-image reference.
  // Backup video model if VidLab 1.5 is overloaded.
  SEEDANCE_FLASH: 'seedance-2.5-flash',
  // Google Nano Banana Pro — image gen fallback.
  NANO_BANANA_PRO: 'nano-banana-pro',
  // VidLab Audio 1 — TTS at $0.005/sec. Used to generate a flat-delivery
  // voice reference that gets passed as input.audio to vidlab-video-flash
  // (which clones voice character and pacing from the reference).
  AUDIO: 'vidlab-audio-1',
} as const;

export type VidlabModelId = (typeof VIDLAB_MODELS)[keyof typeof VIDLAB_MODELS] | string;

/**
 * Systems VidLab lists. Only the one we use.
 */
export const VIDLAB_SYSTEMS = {
  // Full UGC ad: script → character frames → chained clips → finished mp4.
  // Takes an arbitrarily long script via `inputs.script`.
  CREATOR_UGC: 'creator-ugc',
} as const;

export type VidlabSystemId = (typeof VIDLAB_SYSTEMS)[keyof typeof VIDLAB_SYSTEMS] | string;

// ─────────────────────────────────────────────────────────────────────────
// submitVidlabGeneration — POST /v1/generations
// ─────────────────────────────────────────────────────────────────────────

/**
 * Generic submit input. `input` is the model-specific params object
 * (prompt, images, duration, etc.); we don't type the inner shape
 * because every model's `params` is different — the right way to
 * read the shape is GET /v1/models/{id}. Call sites in the workers
 * will build these objects with their own narrow types.
 */
export interface SubmitVidlabGenerationInput {
  userId: string;
  apiKey: string;
  model: VidlabModelId;
  input: Record<string, unknown>;
  /** The most the call may cost. Pass the quote to cap at listed price. */
  maxCostUsd?: number;
  /** Longest wait in seconds before the server refuses the call. */
  maxWaitS?: number;
  /** https URL the server POSTs to once the job ends. We mostly poll. */
  webhookUrl?: string;
  /**
   * Idempotency-Key header. If omitted, we generate a fresh UUID.
   * Pass the SAME key to retry a lost 202 safely; pass a NEW key to
   * retry a failed job.
   */
  idempotencyKey?: string;
  generationJobId?: string;
  generatedCreativeId?: string;
}

export interface SubmitVidlabGenerationResult {
  generation: VidlabGeneration;
  /** The key we actually sent — caller SHOULD persist for retry safety. */
  idempotencyKey: string;
  latencyMs: number;
}

export async function submitVidlabGeneration(
  input: SubmitVidlabGenerationInput,
): Promise<SubmitVidlabGenerationResult> {
  const idempotencyKey = input.idempotencyKey ?? randomUUID();

  const body: Record<string, unknown> = {
    model: input.model,
    input: input.input,
  };
  if (input.maxCostUsd != null) body.max_cost_usd = input.maxCostUsd;
  if (input.maxWaitS != null) body.max_wait_s = input.maxWaitS;
  if (input.webhookUrl) body.webhook_url = input.webhookUrl;

  const result = await callProvider<VidlabGenerationResponse>({
    userId: input.userId,
    provider: 'vidlab',
    url: `${VIDLAB_BASE_URL}/generations`,
    method: 'POST',
    headers: {
      Authorization: `Bearer ${input.apiKey}`,
      'Content-Type': 'application/json',
      'Idempotency-Key': idempotencyKey,
    },
    body,
    timeoutMs: SUBMIT_TIMEOUT_MS,
    requestBodyForLog: {
      model: input.model,
      // Don't log data-URL inputs (they can be MBs of base64).
      input: redactLargeInputs(input.input),
      max_cost_usd: input.maxCostUsd,
      max_wait_s: input.maxWaitS,
      webhook_url: input.webhookUrl,
    },
    generationJobId: input.generationJobId,
    generatedCreativeId: input.generatedCreativeId,
  });

  if (!result.ok) {
    throw buildClientError(result, 'submitVidlabGeneration');
  }

  const gen = result.data?.data;
  if (!gen || typeof gen.id !== 'string') {
    throw new VidlabClientError({
      kind: 'vidlab_unknown',
      status: result.status,
      message: `submitVidlabGeneration: malformed response (missing data.id)`,
      raw: result.rawBody,
    });
  }

  return { generation: gen, idempotencyKey, latencyMs: result.latencyMs };
}

// ─────────────────────────────────────────────────────────────────────────
// pollVidlabGeneration — GET /v1/generations/{id}?wait=60
// ─────────────────────────────────────────────────────────────────────────

export interface PollVidlabGenerationInput {
  userId: string;
  apiKey: string;
  generationId: string;
  /** 0–60. Omit for an immediate snapshot; default 60 for long-poll. */
  waitSeconds?: number;
  generationJobId?: string;
  generatedCreativeId?: string;
}

/**
 * One poll call. Returns the job as it stands at the moment the server
 * answered. Use `waitForVidlabGeneration()` for the common submit-and-
 * wait-until-terminal loop.
 */
export async function pollVidlabGeneration(
  input: PollVidlabGenerationInput,
): Promise<VidlabGeneration> {
  const wait = Math.max(0, Math.min(60, input.waitSeconds ?? 60));
  const url = `${VIDLAB_BASE_URL}/generations/${encodeURIComponent(input.generationId)}?wait=${wait}`;

  const result = await callProvider<VidlabGenerationResponse>({
    userId: input.userId,
    provider: 'vidlab',
    url,
    method: 'GET',
    headers: { Authorization: `Bearer ${input.apiKey}` },
    timeoutMs: POLL_TIMEOUT_MS,
    generationJobId: input.generationJobId,
    generatedCreativeId: input.generatedCreativeId,
  });

  if (!result.ok) {
    throw buildClientError(result, 'pollVidlabGeneration');
  }

  const gen = result.data?.data;
  if (!gen) {
    throw new VidlabClientError({
      kind: 'vidlab_unknown',
      status: result.status,
      message: `pollVidlabGeneration: malformed response (missing data)`,
      raw: result.rawBody,
    });
  }
  return gen;
}

// ─────────────────────────────────────────────────────────────────────────
// waitForVidlabGeneration — submit + poll loop, resolves on terminal
// ─────────────────────────────────────────────────────────────────────────

export interface WaitForVidlabGenerationInput extends SubmitVidlabGenerationInput {
  /** Hard ceiling on the whole submit+poll loop. Default 15 min. */
  overallTimeoutMs?: number;
  /** Called with (job, elapsedMs) after each poll — for telemetry. */
  onProgress?: (gen: VidlabGeneration, elapsedMs: number) => void;
}

export interface WaitForVidlabGenerationResult {
  generation: VidlabGeneration;
  idempotencyKey: string;
}

/**
 * Submit a generation and poll with wait=60 until it is `succeeded` or
 * `failed`. On `failed`, throws a classified VidlabClientError with the
 * server's `retryable` flag preserved. On success, returns the final
 * generation object (outputs[] holds the download URLs).
 *
 * This is the one-call ergonomic the Inngest workers will use. If the
 * outer Inngest function has its own step.* polling, use the lower-level
 * submit/poll primitives instead so step.waitForEvent can hold the wait.
 */
export async function waitForVidlabGeneration(
  input: WaitForVidlabGenerationInput,
): Promise<WaitForVidlabGenerationResult> {
  const overallTimeoutMs = input.overallTimeoutMs ?? 15 * 60 * 1000;
  const start = Date.now();

  const { generation: initial, idempotencyKey } = await submitVidlabGeneration(input);
  input.onProgress?.(initial, Date.now() - start);

  if (isTerminalGeneration(initial)) {
    return finalizeGeneration(initial, idempotencyKey);
  }

  // Poll loop. wait=60 holds each call open up to 60s, so a 15min
  // ceiling is ~15 round trips in the worst case.
  while (true) {
    const elapsed = Date.now() - start;
    if (elapsed > overallTimeoutMs) {
      throw new VidlabClientError({
        kind: 'vidlab_transient',
        status: 0,
        message: `waitForVidlabGeneration: exceeded overall timeout ${overallTimeoutMs}ms (generation ${initial.id} still ${initial.status})`,
      });
    }

    const gen = await pollVidlabGeneration({
      userId: input.userId,
      apiKey: input.apiKey,
      generationId: initial.id,
      waitSeconds: 60,
      generationJobId: input.generationJobId,
      generatedCreativeId: input.generatedCreativeId,
    });
    input.onProgress?.(gen, Date.now() - start);

    if (isTerminalGeneration(gen)) {
      return finalizeGeneration(gen, idempotencyKey);
    }
  }
}

function isTerminalGeneration(g: VidlabGeneration): boolean {
  return g.status === 'succeeded' || g.status === 'failed';
}

function finalizeGeneration(
  g: VidlabGeneration,
  idempotencyKey: string,
): WaitForVidlabGenerationResult {
  if (g.status === 'failed') {
    const err = g.error ?? { code: 'unknown', message: 'Generation failed', retryable: false };
    throw new VidlabClientError({
      kind: classifyJobFailure(err),
      status: 0,
      message: `VidLab generation ${g.id} failed: ${err.message}`,
      code: err.code,
      retryable: err.retryable,
      raw: g,
    });
  }
  return { generation: g, idempotencyKey };
}

// ─────────────────────────────────────────────────────────────────────────
// downloadVidlabContent — GET /v1/generations/{id}/content
// ─────────────────────────────────────────────────────────────────────────

/**
 * Downloads the finished file bytes for a succeeded generation. VidLab
 * stores files 30 days; `outputs[].url` lasts 6 hours but this /content
 * endpoint is a server-side redirect to a fresh signed URL, so it works
 * for the whole 30-day window with just the API key.
 *
 * Caller is responsible for uploading the Buffer to our own storage
 * (Vercel Blob) since the 30-day window is shorter than our ad retention.
 */
export async function downloadVidlabContent(input: {
  apiKey: string;
  generationId: string;
  /** 1-indexed; defaults to first output. */
  outputIndex?: number;
}): Promise<{ buffer: Buffer; mime: string | null; bytes: number }> {
  const suffix = input.outputIndex && input.outputIndex > 1 ? `/${input.outputIndex}` : '';
  const url = `${VIDLAB_BASE_URL}/generations/${encodeURIComponent(input.generationId)}/content${suffix}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${input.apiKey}` },
      redirect: 'follow',
      signal: controller.signal,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new VidlabClientError({
        kind: classifyHttpError(res.status, safeParseJson(text)),
        status: res.status,
        message: `downloadVidlabContent: HTTP ${res.status}: ${extractMessage(safeParseJson(text)) ?? text.slice(0, 200) ?? 'no body'}`,
        code: extractCode(safeParseJson(text)),
        raw: safeParseJson(text),
      });
    }
    const arrayBuffer = await res.arrayBuffer();
    const { Buffer: NodeBuffer } = await import('node:buffer');
    return {
      buffer: NodeBuffer.from(arrayBuffer),
      mime: res.headers.get('content-type'),
      bytes: arrayBuffer.byteLength,
    };
  } catch (err) {
    if (err instanceof VidlabClientError) throw err;
    const isAbort = err instanceof Error && err.name === 'AbortError';
    throw new VidlabClientError({
      kind: 'vidlab_transient',
      status: 0,
      message: isAbort
        ? `downloadVidlabContent: timeout after ${DOWNLOAD_TIMEOUT_MS}ms`
        : `downloadVidlabContent: ${err instanceof Error ? err.message : String(err)}`,
    });
  } finally {
    clearTimeout(timer);
  }
}

// ─────────────────────────────────────────────────────────────────────────
// uploadVidlabFile — POST /v1/uploads (raw binary body)
// ─────────────────────────────────────────────────────────────────────────

export interface VidlabUpload {
  url: string;
  mime: string;
  bytes: number;
  kind: 'image' | 'video' | 'audio';
  /** ISO 8601. Files are deleted 7 days after upload. */
  expires_at: string;
  /** Only present on video/audio where measurable. */
  seconds?: number;
}

export interface UploadVidlabFileInput {
  apiKey: string;
  body: Buffer | Uint8Array;
  /** Real media type — we send this as Content-Type AND the server
   * verifies it against the file's first bytes. Must match. */
  contentType: string;
  /** Optional file name. Not used in the public URL; only persisted
   * in VidLab's own upload record for your own listing. */
  fileName?: string;
}

/**
 * Uploads a file for use in a later /v1/generations call. Bypasses the
 * chokepoint because the body is raw bytes (not JSON) and the response
 * carries a server-signed URL that must be forwarded VERBATIM in the
 * downstream generation's `images` / `audio` / `video` field.
 *
 * Limits (vidlab.ai/docs/uploads):
 *   image  : JPEG/PNG/WEBP/GIF, 20 MB
 *   video  : MP4/MOV/WEBM, 200 MB
 *   audio  : MP3/WAV/M4A/OGG/WEBM, 50 MB
 *
 * Alternative: pass a public https URL directly in the generation body
 * (the server fetches it once, 5 min max). We upload when the asset is
 * behind auth or we don't have a public hosting path.
 */
export async function uploadVidlabFile(input: UploadVidlabFileInput): Promise<VidlabUpload> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${input.apiKey}`,
    'Content-Type': input.contentType,
  };
  if (input.fileName) headers['X-File-Name'] = input.fileName;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPLOAD_TIMEOUT_MS);
  try {
    // Node's fetch accepts both Buffer and Uint8Array at runtime, but
    // the strict lib.dom.d.ts BodyInit excludes Uint8Array<ArrayBufferLike>
    // in some TS versions. packages/ai-providers' tsconfig doesn't
    // include DOM so BodyInit isn't a name; packages/jobs does and
    // narrows Uint8Array out. Widen the local view through a typed
    // init object (RequestInit isn't in scope here either) using
    // Record<string, unknown> — the runtime accepts it.
    const init: Record<string, unknown> = {
      method: 'POST',
      headers,
      body: input.body,
      signal: controller.signal,
    };
    const res = await fetch(`${VIDLAB_BASE_URL}/uploads`, init as Parameters<typeof fetch>[1]);
    const text = await res.text();
    const parsed = safeParseJson(text);
    if (!res.ok) {
      throw new VidlabClientError({
        kind: classifyHttpError(res.status, parsed),
        status: res.status,
        message: `uploadVidlabFile: HTTP ${res.status}: ${extractMessage(parsed) ?? text.slice(0, 200) ?? 'no body'}`,
        code: extractCode(parsed),
        raw: parsed,
      });
    }
    const data =
      parsed && typeof parsed === 'object' ? (parsed as { data?: VidlabUpload }).data : undefined;
    if (!data || typeof data.url !== 'string') {
      throw new VidlabClientError({
        kind: 'vidlab_unknown',
        status: res.status,
        message: `uploadVidlabFile: malformed response (missing data.url)`,
        raw: parsed,
      });
    }
    return data;
  } catch (err) {
    if (err instanceof VidlabClientError) throw err;
    const isAbort = err instanceof Error && err.name === 'AbortError';
    throw new VidlabClientError({
      kind: 'vidlab_transient',
      status: 0,
      message: isAbort
        ? `uploadVidlabFile: timeout after ${UPLOAD_TIMEOUT_MS}ms`
        : `uploadVidlabFile: ${err instanceof Error ? err.message : String(err)}`,
    });
  } finally {
    clearTimeout(timer);
  }
}

// ─────────────────────────────────────────────────────────────────────────
// quoteVidlabGeneration — POST /v1/generations/quote (free, nothing held)
// ─────────────────────────────────────────────────────────────────────────

export interface VidlabQuote {
  object: 'quote';
  model: string;
  variant: string;
  unit: string;
  units: number;
  price_usd: number;
  quoted_usd: number;
  reserved_usd: number;
  estimated_seconds?: number;
  available_usd: number;
  enough_credit: boolean;
  price_note?: string;
}

export async function quoteVidlabGeneration(input: {
  userId: string;
  apiKey: string;
  model: VidlabModelId;
  input: Record<string, unknown>;
}): Promise<VidlabQuote> {
  const result = await callProvider<{ data: VidlabQuote }>({
    userId: input.userId,
    provider: 'vidlab',
    url: `${VIDLAB_BASE_URL}/generations/quote`,
    method: 'POST',
    headers: {
      Authorization: `Bearer ${input.apiKey}`,
      'Content-Type': 'application/json',
    },
    body: { model: input.model, input: input.input },
    timeoutMs: QUOTE_TIMEOUT_MS,
    requestBodyForLog: { model: input.model, input: redactLargeInputs(input.input) },
  });

  if (!result.ok) {
    throw buildClientError(result, 'quoteVidlabGeneration');
  }
  const quote = result.data?.data;
  if (!quote) {
    throw new VidlabClientError({
      kind: 'vidlab_unknown',
      status: result.status,
      message: 'quoteVidlabGeneration: malformed response (missing data)',
      raw: result.rawBody,
    });
  }
  return quote;
}

// ─────────────────────────────────────────────────────────────────────────
// getVidlabBalance — GET /v1/balance
// ─────────────────────────────────────────────────────────────────────────

/**
 * VidLab's balance response. Shape inferred from docs references to
 * `deposits_paused`; the tolerant extractor handles both `{data: {...}}`
 * and flat `{...}` wrappers so a shape drift doesn't silently return 0.
 */
export interface VidlabBalance {
  balance_usd: number;
  deposits_paused: boolean;
}

/**
 * Reads the account balance. Used as a pre-flight safety for system runs:
 * /v1/system-runs has NO server-side price cap (no max_price_usd, no
 * quote endpoint, bills as it goes until the balance runs out — see
 * SKILL.md "A system run is the exception"). The only way to bound
 * worst-case spend on a Creator UGC run is to top up to a known ceiling
 * BEFORE submit and refuse to submit when the balance is above it.
 *
 * Free call — no Idempotency-Key needed, no body, no reservation.
 */
export async function getVidlabBalance(input: {
  userId: string;
  apiKey: string;
}): Promise<VidlabBalance> {
  const result = await callProvider<unknown>({
    userId: input.userId,
    provider: 'vidlab',
    url: `${VIDLAB_BASE_URL}/balance`,
    method: 'GET',
    headers: { Authorization: `Bearer ${input.apiKey}` },
    timeoutMs: QUOTE_TIMEOUT_MS,
  });
  if (!result.ok) {
    throw buildClientError(result, 'getVidlabBalance');
  }
  const extracted = extractBalanceFromBody(result.rawBody);
  if (!extracted) {
    throw new VidlabClientError({
      kind: 'vidlab_unknown',
      status: result.status,
      message: `getVidlabBalance: could not extract balance_usd from response — ${describeRawBody(result.rawBody)}`,
      raw: result.rawBody,
    });
  }
  return extracted;
}

function extractBalanceFromBody(rawBody: unknown): VidlabBalance | null {
  if (!rawBody || typeof rawBody !== 'object') return null;
  const b = rawBody as Record<string, unknown>;

  // Try { data: { balance_usd, deposits_paused } }
  if (b.data && typeof b.data === 'object') {
    const d = b.data as Record<string, unknown>;
    const balance = typeof d.balance_usd === 'number' ? d.balance_usd : null;
    if (balance != null) {
      return {
        balance_usd: balance,
        deposits_paused: d.deposits_paused === true,
      };
    }
    // Credit-denominated alternatives: {available_credits, ...}
    if (typeof d.available_usd === 'number') {
      return {
        balance_usd: d.available_usd,
        deposits_paused: d.deposits_paused === true,
      };
    }
  }

  // Flat shape { balance_usd, deposits_paused }
  if (typeof b.balance_usd === 'number') {
    return {
      balance_usd: b.balance_usd,
      deposits_paused: b.deposits_paused === true,
    };
  }
  if (typeof b.available_usd === 'number') {
    return {
      balance_usd: b.available_usd,
      deposits_paused: b.deposits_paused === true,
    };
  }

  return null;
}

// ─────────────────────────────────────────────────────────────────────────
// System runs — POST /v1/system-runs, GET /v1/system-runs/{id},
//                POST /v1/system-runs/{id}/approve
// ─────────────────────────────────────────────────────────────────────────

export type VidlabSystemRunStatus =
  | 'queued'
  | 'running'
  | 'needs_input'
  | 'needs_approval'
  | 'succeeded'
  | 'failed'
  | 'cancelled';

export interface VidlabSystemRunMadeItem {
  kind: 'image' | 'video' | 'audio';
  url: string;
  label?: string;
}

export interface VidlabSystemRunOutput {
  videos?: { url: string }[];
  images?: { url: string }[];
  audio?: { url: string }[];
  text?: string;
}

export interface VidlabSystemRun {
  id: string;
  status: VidlabSystemRunStatus;
  waiting_for?: 'answers' | 'quote' | 'checkpoint' | null;
  message?: string;
  made?: VidlabSystemRunMadeItem[];
  output?: VidlabSystemRunOutput;
  error?: { code: string; message: string };
  next_action?: string;
}

interface VidlabSystemRunResponse {
  data: VidlabSystemRun;
}

/**
 * VidLab's system-runs API has been seen returning the run in a few
 * shapes in the wild:
 *   - { data: { id: "run_..", status, ... } }    (standard, matches /v1/generations)
 *   - { id: "run_..", status, ... }              (flat — top-level run)
 *   - { run: { id: "run_..", ... } }             (run-keyed envelope)
 *   - { run_id: "run_..", status, ... }          (run_id alias)
 *
 * This extractor tries each shape and returns a normalized VidlabSystemRun.
 * On miss we hand the caller `null` so it can throw a VidlabClientError
 * that includes the raw body excerpt — makes real-world shape drift easy
 * to diagnose without a deploy.
 */
function extractSystemRunFromBody(rawBody: unknown): VidlabSystemRun | null {
  if (!rawBody || typeof rawBody !== 'object') return null;
  const b = rawBody as Record<string, unknown>;

  // Shape 1: { data: { id, status, ... } }
  if (b.data && typeof b.data === 'object') {
    const d = b.data as Record<string, unknown>;
    if (typeof d.id === 'string') return b.data as VidlabSystemRun;
    if (typeof d.run_id === 'string') {
      return { ...(b.data as object), id: d.run_id } as VidlabSystemRun;
    }
  }

  // Shape 2: { run: { id, status, ... } }
  if (b.run && typeof b.run === 'object') {
    const r = b.run as Record<string, unknown>;
    if (typeof r.id === 'string') return b.run as VidlabSystemRun;
  }

  // Shape 3: flat top-level run with id
  if (typeof b.id === 'string') return rawBody as VidlabSystemRun;

  // Shape 4: flat top-level with run_id alias
  if (typeof b.run_id === 'string') {
    return { ...b, id: b.run_id } as VidlabSystemRun;
  }

  return null;
}

function describeRawBody(rawBody: unknown): string {
  if (rawBody == null) return 'null';
  if (typeof rawBody !== 'object') return `${typeof rawBody}: ${String(rawBody).slice(0, 200)}`;
  try {
    const keys = Object.keys(rawBody).slice(0, 8).join(',');
    const excerpt = JSON.stringify(rawBody).slice(0, 400);
    return `keys=[${keys}] body=${excerpt}`;
  } catch {
    return '(unserializable object)';
  }
}

export interface SubmitVidlabSystemRunInput {
  userId: string;
  apiKey: string;
  system: VidlabSystemId;
  prompt: string;
  /** 'pipeline' = no checkpoints, run straight through. */
  mode?: 'guided' | 'pipeline';
  /**
   * @deprecated DO NOT USE. max_price_usd is NOT documented on /v1/system-runs
   * (see SKILL.md line 163: "a system run is the exception: it names no
   * price and asks for no yes to one"). Polish-31.0.4 sent it anyway with
   * value $3 and VidLab silently ignored it — a single Creator UGC run
   * then spent $8.27. Kept as a typed field only so existing callers
   * typecheck during the removal; new call sites must omit it.
   */
  maxPriceUsd?: number;
  /** 'none' / 'key' / 'all' — default 'key' (script + frames + first clip). */
  checkpoints?: 'none' | 'key' | 'all';
  /** 'fast' / 'balanced' / 'quality'. */
  media?: 'fast' | 'balanced' | 'quality';
  /** Our own verbatim script. If passed, no script checkpoint — Creator UGC
   * says it word-for-word, at whatever length it is. */
  inputs?: {
    script?: string;
    images?: string[];
    audio?: string;
    video?: string;
    product_name?: string;
    brief?: string;
    aspect_ratio?: '9:16' | '16:9' | '1:1' | '4:5';
  };
  webhookUrl?: string;
  idempotencyKey?: string;
}

export async function submitVidlabSystemRun(
  input: SubmitVidlabSystemRunInput,
): Promise<VidlabSystemRun> {
  const body: Record<string, unknown> = {
    system: input.system,
    prompt: input.prompt,
  };
  if (input.mode) body.mode = input.mode;
  // max_price_usd intentionally NOT sent — SKILL.md confirms system-runs
  // ignore it. Callers passing maxPriceUsd are warned by the @deprecated
  // tag but the value never reaches VidLab.
  if (input.checkpoints) body.checkpoints = input.checkpoints;
  if (input.media) body.media = input.media;
  if (input.inputs) body.inputs = input.inputs;
  if (input.webhookUrl) body.webhook_url = input.webhookUrl;

  const headers: Record<string, string> = {
    Authorization: `Bearer ${input.apiKey}`,
    'Content-Type': 'application/json',
  };
  if (input.idempotencyKey) headers['Idempotency-Key'] = input.idempotencyKey;

  const result = await callProvider<VidlabSystemRunResponse>({
    userId: input.userId,
    provider: 'vidlab',
    url: `${VIDLAB_BASE_URL}/system-runs`,
    method: 'POST',
    headers,
    body,
    timeoutMs: SYSTEM_RUN_TIMEOUT_MS,
    requestBodyForLog: {
      system: input.system,
      prompt: input.prompt.slice(0, 500),
      mode: input.mode,
    },
  });

  if (!result.ok) {
    throw buildClientError(result, 'submitVidlabSystemRun');
  }
  const run = extractSystemRunFromBody(result.rawBody);
  if (!run) {
    throw new VidlabClientError({
      kind: 'vidlab_unknown',
      status: result.status,
      message: `submitVidlabSystemRun: could not extract run.id from response — ${describeRawBody(result.rawBody)}`,
      raw: result.rawBody,
    });
  }
  return run;
}

export async function readVidlabSystemRun(input: {
  userId: string;
  apiKey: string;
  runId: string;
}): Promise<VidlabSystemRun> {
  const result = await callProvider<VidlabSystemRunResponse>({
    userId: input.userId,
    provider: 'vidlab',
    url: `${VIDLAB_BASE_URL}/system-runs/${encodeURIComponent(input.runId)}`,
    method: 'GET',
    headers: { Authorization: `Bearer ${input.apiKey}` },
    timeoutMs: SYSTEM_RUN_TIMEOUT_MS,
  });
  if (!result.ok) {
    throw buildClientError(result, 'readVidlabSystemRun');
  }
  const run = extractSystemRunFromBody(result.rawBody);
  if (!run) {
    throw new VidlabClientError({
      kind: 'vidlab_unknown',
      status: result.status,
      message: `readVidlabSystemRun: could not extract run from response — ${describeRawBody(result.rawBody)}`,
      raw: result.rawBody,
    });
  }
  return run;
}

export async function approveVidlabSystemRun(input: {
  userId: string;
  apiKey: string;
  runId: string;
  /** Specific checkpoint to approve, else the one that's waiting. */
  checkpointId?: string;
  /** 'Yes, and run the rest without stopping.' */
  runRest?: boolean;
}): Promise<VidlabSystemRun> {
  const body: Record<string, unknown> = {};
  if (input.checkpointId) body.checkpoint_id = input.checkpointId;
  if (input.runRest) body.run_rest = true;

  const result = await callProvider<VidlabSystemRunResponse>({
    userId: input.userId,
    provider: 'vidlab',
    url: `${VIDLAB_BASE_URL}/system-runs/${encodeURIComponent(input.runId)}/approve`,
    method: 'POST',
    headers: {
      Authorization: `Bearer ${input.apiKey}`,
      'Content-Type': 'application/json',
    },
    body,
    timeoutMs: SYSTEM_RUN_TIMEOUT_MS,
  });
  if (!result.ok) {
    throw buildClientError(result, 'approveVidlabSystemRun');
  }
  const run = extractSystemRunFromBody(result.rawBody);
  if (!run) {
    throw new VidlabClientError({
      kind: 'vidlab_unknown',
      status: result.status,
      message: `approveVidlabSystemRun: could not extract run from response — ${describeRawBody(result.rawBody)}`,
      raw: result.rawBody,
    });
  }
  return run;
}

/**
 * Convenience: pipeline-mode Creator UGC run with our own script, waiting
 * until the finished video lands (or the run fails). Poll every 10s.
 * Use this from workers that want "give me the mp4" ergonomics; use the
 * lower-level submit / read / approve primitives if the worker needs to
 * drive checkpoints itself.
 */
export async function runCreatorUgcPipeline(input: {
  userId: string;
  apiKey: string;
  script: string;
  images?: string[];
  aspectRatio?: '9:16' | '16:9' | '1:1' | '4:5';
  productName?: string;
  brief?: string;
  /** @deprecated No-op — see SubmitVidlabSystemRunInput.maxPriceUsd. */
  maxPriceUsd?: number;
  /** Hard ceiling on the whole run. Default 20 minutes. */
  overallTimeoutMs?: number;
  /** Poll interval. Server-side nothing holds open > 10s so this is a plain sleep. */
  pollIntervalMs?: number;
  onProgress?: (run: VidlabSystemRun, elapsedMs: number) => void;
}): Promise<VidlabSystemRun> {
  const overallTimeoutMs = input.overallTimeoutMs ?? 20 * 60 * 1000;
  const pollIntervalMs = input.pollIntervalMs ?? 10_000;
  const start = Date.now();

  const initial = await submitVidlabSystemRun({
    userId: input.userId,
    apiKey: input.apiKey,
    system: VIDLAB_SYSTEMS.CREATOR_UGC,
    prompt: `Creator UGC ad. Script will be spoken verbatim by the creator.`,
    mode: 'pipeline',
    maxPriceUsd: input.maxPriceUsd,
    inputs: {
      script: input.script,
      images: input.images,
      aspect_ratio: input.aspectRatio ?? '9:16',
      product_name: input.productName,
      brief: input.brief,
    },
  });
  input.onProgress?.(initial, 0);

  if (isTerminalSystemRun(initial)) return finalizeSystemRun(initial);

  while (true) {
    const elapsed = Date.now() - start;
    if (elapsed > overallTimeoutMs) {
      throw new VidlabClientError({
        kind: 'vidlab_transient',
        status: 0,
        message: `runCreatorUgcPipeline: exceeded overall timeout ${overallTimeoutMs}ms (run ${initial.id} still ${initial.status})`,
      });
    }
    await sleep(pollIntervalMs);
    const run = await readVidlabSystemRun({
      userId: input.userId,
      apiKey: input.apiKey,
      runId: initial.id,
    });
    input.onProgress?.(run, Date.now() - start);
    if (isTerminalSystemRun(run)) return finalizeSystemRun(run);
  }
}

function isTerminalSystemRun(r: VidlabSystemRun): boolean {
  return r.status === 'succeeded' || r.status === 'failed' || r.status === 'cancelled';
}

function finalizeSystemRun(r: VidlabSystemRun): VidlabSystemRun {
  if (r.status === 'failed' || r.status === 'cancelled') {
    throw new VidlabClientError({
      kind: 'vidlab_failed',
      status: 0,
      message: `VidLab system run ${r.id} ${r.status}: ${r.error?.message ?? r.message ?? 'unknown'}`,
      code: r.error?.code,
      raw: r,
    });
  }
  return r;
}

// ─────────────────────────────────────────────────────────────────────────
// callVidlabChat — POST /v1/chat/completions (OpenAI-compatible)
// ─────────────────────────────────────────────────────────────────────────

export interface VidlabChatMessage {
  role: 'system' | 'developer' | 'user' | 'assistant' | 'tool';
  content:
    | string
    | Array<{ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }>;
  // Claude reasoning: pass the sealed block from the previous turn verbatim.
  // We don't type it — opaque to callers.
  reasoning_details?: unknown;
  tool_call_id?: string;
}

export interface VidlabChatResponse {
  id: string;
  object: 'chat.completion';
  created: number;
  model: string;
  choices: Array<{
    index: number;
    message: {
      role: 'assistant';
      content: string | null;
      refusal?: string | null;
      reasoning_details?: unknown;
      tool_calls?: unknown[];
    };
    finish_reason: 'stop' | 'length' | 'tool_calls' | 'content_filter' | string;
  }>;
  usage: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
    prompt_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number };
    price_usd?: number | string;
  };
}

export interface CallVidlabChatInput {
  userId: string;
  apiKey: string;
  model: 'claude-opus-5.5' | 'claude-fable-5.2' | 'gemini-4-neon' | string;
  messages: VidlabChatMessage[];
  maxTokens?: number;
  reasoningEffort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  responseFormat?: { type: 'text' | 'json_object' } | { type: 'json_schema'; json_schema: unknown };
  temperature?: number;
  topP?: number;
  seed?: number;
  stop?: string | string[];
  idempotencyKey?: string;
  generationJobId?: string;
}

export async function callVidlabChat(input: CallVidlabChatInput): Promise<VidlabChatResponse> {
  const body: Record<string, unknown> = {
    model: input.model,
    messages: input.messages,
  };
  if (input.maxTokens != null) body.max_tokens = input.maxTokens;
  if (input.reasoningEffort) body.reasoning_effort = input.reasoningEffort;
  if (input.responseFormat) body.response_format = input.responseFormat;
  if (input.temperature != null) body.temperature = input.temperature;
  if (input.topP != null) body.top_p = input.topP;
  if (input.seed != null) body.seed = input.seed;
  if (input.stop != null) body.stop = input.stop;

  const headers: Record<string, string> = {
    Authorization: `Bearer ${input.apiKey}`,
    'Content-Type': 'application/json',
  };
  if (input.idempotencyKey) headers['Idempotency-Key'] = input.idempotencyKey;

  const result = await callProvider<VidlabChatResponse>({
    userId: input.userId,
    provider: 'vidlab',
    url: `${VIDLAB_BASE_URL}/chat/completions`,
    method: 'POST',
    headers,
    body,
    timeoutMs: CHAT_TIMEOUT_MS,
    requestBodyForLog: {
      model: input.model,
      message_count: input.messages.length,
      max_tokens: input.maxTokens,
      reasoning_effort: input.reasoningEffort,
    },
    generationJobId: input.generationJobId,
  });

  if (!result.ok) {
    throw buildClientError(result, 'callVidlabChat');
  }
  const payload = result.data;
  if (!payload || !Array.isArray(payload.choices)) {
    throw new VidlabClientError({
      kind: 'vidlab_unknown',
      status: result.status,
      message: 'callVidlabChat: malformed response (missing choices)',
      raw: result.rawBody,
    });
  }
  return payload;
}

// ─────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────

function buildClientError(
  // discriminated union from chokepoint — only the error branch gets here
  result: { ok: false; status: number; errorMessage: string; rawBody: unknown },
  callerName: string,
): VidlabClientError {
  const code = extractCode(result.rawBody);
  const msg = extractMessage(result.rawBody) ?? result.errorMessage;
  return new VidlabClientError({
    kind: classifyHttpError(result.status, result.rawBody),
    status: result.status,
    message: `${callerName}: ${msg}`,
    code,
    retryable: result.status >= 500 || result.status === 429,
    raw: result.rawBody,
  });
}

function redactLargeInputs(input: Record<string, unknown>): Record<string, unknown> {
  // Keep the audit log small: if images/audio/video is a huge base64
  // data URL, replace it with a length-only marker.
  const redacted: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input)) {
    if (typeof v === 'string' && v.startsWith('data:') && v.length > 256) {
      redacted[k] = `[data_url len=${v.length}]`;
    } else if (Array.isArray(v)) {
      redacted[k] = v.map((item) => {
        if (typeof item === 'string' && item.startsWith('data:') && item.length > 256) {
          return `[data_url len=${item.length}]`;
        }
        return item;
      });
    } else {
      redacted[k] = v;
    }
  }
  return redacted;
}

function safeParseJson(text: string): unknown {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return { _non_json_body: text.slice(0, 2000) };
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
