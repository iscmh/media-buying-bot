/**
 * Polish-31.0.45: TopView (topview.ai) photo-avatar API client.
 *
 * Alternative to VidLab 1.5 after VidLab paused /v1/system-runs. The
 * TopView Avatar 4 API builds a full 120s talking-head in ONE submit
 * from a persona image + voiceId + verbatim ttsText — so unlike the
 * VidLab direct chain we don't chunk the script, don't need ffmpeg
 * concat, don't fight end-of-clip dramatic beats. Price at Business
 * annual: ~$1.06 per 60s, or $0.53 with offPeak=true.
 *
 * ## Submit → poll → download  (Photo Avatar — Avatar4 flow)
 *
 *   POST /v1/photo_avatar/task/submit        → { result: { taskId } }
 *   GET  /v1/photo_avatar/task/query?taskId  → { result: { status, videoUrl, costCredit, ... } }
 *   GET  (download videoUrl directly)
 *
 * Status enum: 1 = queued, 2 = running, 3 = succeeded, 4 = failed.
 *
 * ## Voice cloning
 *
 *   POST /v1/voice/clone/task/submit         → clone a voice from a 10s–5min
 *                                              audio sample, returns a voiceId
 *   GET  /v1/voice/clone/task/query          → poll clone status
 *
 * ## File uploads (for persona images + voice samples)  — 31.0.47 fix
 *
 *   GET  /v1/upload/credential?format=<kind> → { result: { fileId, fileName, format, uploadUrl } }
 *   PUT  (upload file bytes to uploadUrl)    → S3-style upload, no body in response
 *   GET  /v1/upload/check?fileId=<id>        → { result: <bool> } (optional)
 *
 *   The upload-credential call is a GET with a query param, NOT a POST.
 *   31.0.45 build used POST /v1/file/upload_credential and got HTTP 401
 *   (misleading status — the route didn't exist, TopView's gateway
 *   returned 401 on any unknown authenticated path).
 *
 * ## Auth
 *
 *   Authorization: Bearer <TOPVIEW_API_KEY>
 *   Topview-Uid:    <your account UID from dashboard → API Settings>
 *
 *   The UID is the account owner's UID, NOT a per-tenant string we make
 *   up. If the UID field is empty on the dashboard, double-clicking the
 *   profile avatar on the main page copies it to the clipboard (per
 *   TopView's older community docs).
 *
 * ## Pricing
 *
 *   avatar4:     0.1 credits/sec  ($0.0176/sec on Business → $1.06 per 60s)
 *   avatar4Fast: 0.06 credits/sec ($0.0106/sec on Business → $0.64 per 60s)
 *   avatar5:     0.1 credits/sec  (no offPeak)
 *   offPeak=true: 50% off, 24h fallback timeout — don't use for SLA'd campaigns.
 *
 * Response envelope: `{code, message, result}` (not `{code, msg, data}` as
 * 31.0.45 assumed). `code: 0` = success; non-zero = logical failure with
 * message in `message`.
 */

import type { Buffer } from 'node:buffer';
import { callProvider } from './chokepoint';

export const TOPVIEW_BASE_URL = 'https://api.topview.ai/v1';

const SUBMIT_TIMEOUT_MS = 30_000;
const POLL_TIMEOUT_MS = 30_000;
const UPLOAD_CRED_TIMEOUT_MS = 15_000;
const UPLOAD_TIMEOUT_MS = 180_000;

/**
 * TopView photo-avatar task status. Numeric enum per their docs.
 *   1 = queued, 2 = running, 3 = succeeded, 4 = failed.
 */
export type TopviewTaskStatus = 1 | 2 | 3 | 4;

export function isTopviewTerminal(status: TopviewTaskStatus): boolean {
  return status === 3 || status === 4;
}
export function isTopviewSucceeded(status: TopviewTaskStatus): boolean {
  return status === 3;
}

export interface TopviewPhotoAvatarTask {
  taskId: string;
  status: TopviewTaskStatus;
  videoUrl?: string;
  coverUrl?: string;
  costCredit?: number;
  mode?: string;
  duration?: number;
  errorMsg?: string;
  errorCode?: string;
  createdAt?: string;
  finishedAt?: string;
}

export interface TopviewVoiceCloneTask {
  taskId: string;
  status: TopviewTaskStatus;
  voiceId?: string;
  errorMsg?: string;
}

export type TopviewErrorKind =
  | 'topview_invalid_input'
  | 'topview_unauthorized'
  | 'topview_insufficient'
  | 'topview_rate_limited'
  | 'topview_content_policy'
  | 'topview_transient'
  | 'topview_failed'
  | 'topview_unknown';

export class TopviewClientError extends Error {
  readonly kind: TopviewErrorKind;
  readonly httpStatus: number;
  readonly code: number | string | undefined;
  readonly raw: unknown;

  constructor(opts: {
    kind: TopviewErrorKind;
    httpStatus: number;
    message: string;
    code?: number | string;
    raw?: unknown;
  }) {
    super(opts.message);
    this.name = 'TopviewClientError';
    this.kind = opts.kind;
    this.httpStatus = opts.httpStatus;
    this.code = opts.code;
    this.raw = opts.raw;
  }
}

function classifyTopviewError(
  httpStatus: number,
  code: number | string | undefined,
  msg: string,
): TopviewErrorKind {
  const lower = msg.toLowerCase();
  if (httpStatus === 401) return 'topview_unauthorized';
  if (httpStatus === 429) return 'topview_rate_limited';
  if (httpStatus >= 500) return 'topview_transient';
  if (lower.includes('insufficient') || lower.includes('credit')) return 'topview_insufficient';
  if (lower.includes('policy') || lower.includes('forbidden content'))
    return 'topview_content_policy';
  if (lower.includes('invalid') || lower.includes('required')) return 'topview_invalid_input';
  if (typeof code === 'number' && code !== 0) return 'topview_failed';
  return 'topview_unknown';
}

/** TopView response envelope. Current docs show `{code, message, result}`;
 * older endpoints historically used `{code, msg, data}`. We accept both
 * shapes to survive silent API tweaks. */
interface TopviewEnvelope<T> {
  code: number;
  message?: string;
  msg?: string;
  result?: T | null;
  data?: T | null;
}

function pickEnvelopeMessage(env: TopviewEnvelope<unknown>): string {
  return env.message ?? env.msg ?? '';
}

function pickEnvelopePayload<T>(env: TopviewEnvelope<T>): T | null | undefined {
  // Prefer the current-docs shape; fall back to the legacy one.
  return env.result ?? env.data;
}

function unwrap<T>(
  result: {
    ok: boolean;
    status: number;
    data?: TopviewEnvelope<T> | null;
    rawBody?: unknown;
    errorMessage?: string;
  },
  op: string,
  diag?: { uid?: string; apiKey?: string },
): T {
  if (!result.ok) {
    const msg = result.errorMessage ?? `${op}: HTTP ${result.status}`;
    const code = extractCode(result.rawBody);
    // 31.0.49: on 401, surface the first/last 4 chars of UID + API key
    // so the operator can confirm the Vercel env vars actually hold what
    // they think. Does NOT leak the full secret.
    let authDiag = '';
    if (result.status === 401 && diag) {
      const uidTag = diag.uid
        ? `${diag.uid.slice(0, 4)}…${diag.uid.slice(-4)} (len=${diag.uid.length})`
        : '<empty>';
      const keyTag = diag.apiKey
        ? `${diag.apiKey.slice(0, 4)}…${diag.apiKey.slice(-4)} (len=${diag.apiKey.length})`
        : '<empty>';
      authDiag = ` [sent Topview-Uid=${uidTag}, Authorization=Bearer ${keyTag}]`;
    }
    const rawExcerpt =
      typeof result.rawBody === 'string'
        ? ` [body: ${result.rawBody.slice(0, 200)}]`
        : result.rawBody
          ? ` [body: ${JSON.stringify(result.rawBody).slice(0, 200)}]`
          : '';
    throw new TopviewClientError({
      kind: classifyTopviewError(result.status, code, msg),
      httpStatus: result.status,
      message: `${op}: ${msg}${authDiag}${rawExcerpt}`,
      code,
      raw: result.rawBody,
    });
  }
  const env = result.data;
  if (!env) {
    throw new TopviewClientError({
      kind: 'topview_unknown',
      httpStatus: result.status,
      message: `${op}: empty response body`,
      raw: result.rawBody,
    });
  }
  if (env.code !== 0) {
    const msg = pickEnvelopeMessage(env);
    throw new TopviewClientError({
      kind: classifyTopviewError(result.status, env.code, msg),
      httpStatus: result.status,
      message: `${op}: ${msg || 'unknown error'} (code=${env.code})`,
      code: env.code,
      raw: env,
    });
  }
  const payload = pickEnvelopePayload(env);
  if (payload === null || payload === undefined) {
    throw new TopviewClientError({
      kind: 'topview_unknown',
      httpStatus: result.status,
      message: `${op}: code=0 but result/data is null`,
      raw: env,
    });
  }
  return payload;
}

function extractCode(raw: unknown): number | string | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const c = (raw as Record<string, unknown>).code;
  if (typeof c === 'number' || typeof c === 'string') return c;
  return undefined;
}

function authHeaders(apiKey: string, uid: string): Record<string, string> {
  return {
    Authorization: `Bearer ${apiKey}`,
    'Topview-Uid': uid,
    'Content-Type': 'application/json',
  };
}

export function redactTopviewApiKey(input: string): string {
  return input.replace(/sk-[A-Za-z0-9_-]+|tv_[A-Za-z0-9_-]+/g, (match) => {
    const tail = match.slice(-4);
    return `${match.slice(0, 4)}…${tail}`;
  });
}

// ─────────────────────────────────────────────────────────────────────────
// File upload: get upload credential → PUT bytes → return fileId
// ─────────────────────────────────────────────────────────────────────────

/** TopView's `format` query param on the upload-credential call is a
 * lowercase FILE EXTENSION (no dot), NOT a category or MIME type. From
 * the official topviewai/skill scripts/shared/upload.py: accepted values
 * are png, jpg, jpeg, bmp, webp, mp3, wav, m4a, mp4, avi, mov.
 *
 * Polish-31.0.47 passed `format=image` and got HTTP 401 from TopView's
 * auth gateway — it rejects invalid format values that way instead of
 * returning a cleaner 400. */
export type TopviewUploadFormat =
  | 'png'
  | 'jpg'
  | 'jpeg'
  | 'bmp'
  | 'webp'
  | 'mp3'
  | 'wav'
  | 'm4a'
  | 'mp4'
  | 'avi'
  | 'mov';

/** Upload a buffer to TopView and return a fileId ref usable in submit calls.
 *
 * Three-step flow per current docs:
 *   1. GET /v1/upload/credential?format=<kind> → {fileId, fileName, format, uploadUrl}
 *   2. PUT bytes to uploadUrl
 *   3. (optional) GET /v1/upload/check?fileId=<id> to verify
 *
 * We skip step 3 — the submit call's own error handling catches a bad
 * fileId. One less round-trip per variant.
 */
export async function uploadTopviewFile(input: {
  userId: string;
  apiKey: string;
  uid: string;
  buffer: Buffer;
  contentType: string;
  filename: string;
  /** TopView-side classification of the file. Driven by what we're uploading. */
  format: TopviewUploadFormat;
  generationJobId?: string;
}): Promise<{ fileId: string }> {
  // Step 1: GET credential.
  const credResult = await callProvider<
    TopviewEnvelope<{
      uploadUrl: string;
      fileId: string;
      fileName?: string;
      format?: string;
    }>
  >({
    userId: input.userId,
    provider: 'topview',
    // Match the official topviewai/skill upload.py exactly: both query
    // params present (needAccelerateUrl empty). The empty value is on
    // purpose; omitting the param entirely sometimes trips validation.
    url: `${TOPVIEW_BASE_URL}/upload/credential?format=${encodeURIComponent(input.format)}&needAccelerateUrl=`,
    method: 'GET',
    headers: authHeaders(input.apiKey, input.uid),
    timeoutMs: UPLOAD_CRED_TIMEOUT_MS,
    generationJobId: input.generationJobId,
  });
  const cred = unwrap(credResult, 'uploadTopviewFile.credential', {
    uid: input.uid,
    apiKey: input.apiKey,
  });

  // Step 2: PUT bytes to S3-style uploadUrl.
  const putRes = await fetch(cred.uploadUrl, {
    method: 'PUT',
    headers: {
      'Content-Type': input.contentType,
    },
    // Node 18+ fetch accepts a Buffer as body (Uint8Array under the hood).
    // Cast through unknown — lib.dom BodyInit type excludes Buffer.
    body: input.buffer as unknown as ArrayBuffer,
    signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
  });
  if (!putRes.ok) {
    throw new TopviewClientError({
      kind: 'topview_transient',
      httpStatus: putRes.status,
      message: `uploadTopviewFile.put: PUT failed HTTP ${putRes.status} ${putRes.statusText}`,
    });
  }

  return { fileId: cred.fileId };
}

/** Upload a file by URL. We fetch the bytes server-side then forward to
 * TopView's presigned PUT. Used to turn our ugc-image-1 start-frame URL
 * (short-lived signed) or vidlab-audio-1 voice-ref URL into stable
 * TopView fileIds.
 */
export async function uploadTopviewFileFromUrl(input: {
  userId: string;
  apiKey: string;
  uid: string;
  sourceUrl: string;
  contentType: string;
  filename: string;
  format: TopviewUploadFormat;
  generationJobId?: string;
}): Promise<{ fileId: string }> {
  const res = await fetch(input.sourceUrl, { signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS) });
  if (!res.ok) {
    throw new TopviewClientError({
      kind: 'topview_transient',
      httpStatus: res.status,
      message: `uploadTopviewFileFromUrl.fetch: HTTP ${res.status}`,
    });
  }
  const { Buffer: NodeBuffer } = await import('node:buffer');
  const buffer = NodeBuffer.from(await res.arrayBuffer());
  return uploadTopviewFile({
    userId: input.userId,
    apiKey: input.apiKey,
    uid: input.uid,
    buffer,
    contentType: input.contentType,
    filename: input.filename,
    format: input.format,
    generationJobId: input.generationJobId,
  });
}

// ─────────────────────────────────────────────────────────────────────────
// Voice clone
// ─────────────────────────────────────────────────────────────────────────

export interface SubmitTopviewVoiceCloneInput {
  userId: string;
  apiKey: string;
  uid: string;
  /** TopView fileId from uploadTopviewFile. 10s–5min, mp3/wav, <10MB. */
  originVoiceFileId: string;
  voiceModel?: 'elevenlabs-v2.5' | 'elevenlabs-v3' | 'minimax-v2.5';
  generationJobId?: string;
}

export async function submitTopviewVoiceClone(
  input: SubmitTopviewVoiceCloneInput,
): Promise<{ taskId: string }> {
  const body = {
    originVoiceFileId: input.originVoiceFileId,
    ...(input.voiceModel ? { voiceModel: input.voiceModel } : {}),
  };
  const result = await callProvider<TopviewEnvelope<{ taskId: string }>>({
    userId: input.userId,
    provider: 'topview',
    url: `${TOPVIEW_BASE_URL}/voice/clone/task/submit`,
    method: 'POST',
    headers: authHeaders(input.apiKey, input.uid),
    body,
    requestBodyForLog: body,
    timeoutMs: SUBMIT_TIMEOUT_MS,
    generationJobId: input.generationJobId,
  });
  const data = unwrap(result, 'submitTopviewVoiceClone');
  return { taskId: data.taskId };
}

export async function queryTopviewVoiceClone(input: {
  userId: string;
  apiKey: string;
  uid: string;
  taskId: string;
  generationJobId?: string;
}): Promise<TopviewVoiceCloneTask> {
  const url = `${TOPVIEW_BASE_URL}/voice/clone/task/query?taskId=${encodeURIComponent(input.taskId)}`;
  const result = await callProvider<TopviewEnvelope<TopviewVoiceCloneTask>>({
    userId: input.userId,
    provider: 'topview',
    url,
    method: 'GET',
    headers: authHeaders(input.apiKey, input.uid),
    timeoutMs: POLL_TIMEOUT_MS,
    generationJobId: input.generationJobId,
  });
  return unwrap(result, 'queryTopviewVoiceClone');
}

// ─────────────────────────────────────────────────────────────────────────
// Photo avatar (the main video-generation call)
// ─────────────────────────────────────────────────────────────────────────

export type TopviewAvatarMode = 'avatar2' | 'avatar4' | 'avatar4Fast' | 'avatar5';

export interface SubmitTopviewPhotoAvatarInput {
  userId: string;
  apiKey: string;
  uid: string;
  /** Avatar model. `avatar4` is our default — $0.02/sec at Business, 120s cap. */
  mode: TopviewAvatarMode;
  /** EITHER a stock avatarId OR our uploaded templateImageFileId. */
  templateImageFileId?: string;
  avatarId?: string;
  /** scriptMode='text' with ttsText+voiceId (our path), or 'audio' with audioFileId. */
  scriptMode: 'text' | 'audio';
  ttsText?: string;
  voiceId?: string;
  audioFileId?: string;
  /** Optional 600-char motion/expression prompt. */
  customMotion?: string;
  /** 50% off, 24h fallback timeout. */
  offPeak?: boolean;
  /** Optional webhook — we poll instead. */
  noticeUrl?: string;
  generationJobId?: string;
}

export async function submitTopviewPhotoAvatar(
  input: SubmitTopviewPhotoAvatarInput,
): Promise<{ taskId: string }> {
  if (!input.templateImageFileId && !input.avatarId) {
    throw new TopviewClientError({
      kind: 'topview_invalid_input',
      httpStatus: 0,
      message: 'submitTopviewPhotoAvatar: either templateImageFileId or avatarId is required',
    });
  }
  if (input.scriptMode === 'text' && (!input.ttsText || !input.voiceId)) {
    throw new TopviewClientError({
      kind: 'topview_invalid_input',
      httpStatus: 0,
      message: 'submitTopviewPhotoAvatar: scriptMode=text requires ttsText and voiceId',
    });
  }
  if (input.scriptMode === 'audio' && !input.audioFileId) {
    throw new TopviewClientError({
      kind: 'topview_invalid_input',
      httpStatus: 0,
      message: 'submitTopviewPhotoAvatar: scriptMode=audio requires audioFileId',
    });
  }

  const body = {
    mode: input.mode,
    scriptMode: input.scriptMode,
    ...(input.templateImageFileId ? { templateImageFileId: input.templateImageFileId } : {}),
    ...(input.avatarId ? { avatarId: input.avatarId } : {}),
    ...(input.ttsText ? { ttsText: input.ttsText } : {}),
    ...(input.voiceId ? { voiceId: input.voiceId } : {}),
    ...(input.audioFileId ? { audioFileId: input.audioFileId } : {}),
    ...(input.customMotion ? { customMotion: input.customMotion } : {}),
    ...(input.offPeak ? { offPeak: true } : {}),
    ...(input.noticeUrl ? { noticeUrl: input.noticeUrl } : {}),
  };

  const result = await callProvider<TopviewEnvelope<{ taskId: string }>>({
    userId: input.userId,
    provider: 'topview',
    url: `${TOPVIEW_BASE_URL}/photo_avatar/task/submit`,
    method: 'POST',
    headers: authHeaders(input.apiKey, input.uid),
    body,
    requestBodyForLog: {
      ...body,
      // Script text can contain PII (customer names, offers). Keep length
      // only for the audit trail — the full text is reconstructable from
      // the generation_jobs row.
      ttsText: input.ttsText ? `[${input.ttsText.length} chars]` : undefined,
    },
    timeoutMs: SUBMIT_TIMEOUT_MS,
    generationJobId: input.generationJobId,
  });

  const data = unwrap(result, 'submitTopviewPhotoAvatar');
  return { taskId: data.taskId };
}

export async function queryTopviewPhotoAvatar(input: {
  userId: string;
  apiKey: string;
  uid: string;
  taskId: string;
  generationJobId?: string;
}): Promise<TopviewPhotoAvatarTask> {
  const url = `${TOPVIEW_BASE_URL}/photo_avatar/task/query?taskId=${encodeURIComponent(input.taskId)}`;
  const result = await callProvider<TopviewEnvelope<TopviewPhotoAvatarTask>>({
    userId: input.userId,
    provider: 'topview',
    url,
    method: 'GET',
    headers: authHeaders(input.apiKey, input.uid),
    timeoutMs: POLL_TIMEOUT_MS,
    generationJobId: input.generationJobId,
  });
  return unwrap(result, 'queryTopviewPhotoAvatar');
}

// ─────────────────────────────────────────────────────────────────────────
// Convenience: resolve API key + uid from env
// ─────────────────────────────────────────────────────────────────────────

/**
 * Resolve the TopView API key from env. We intentionally don't gate on a
 * prefix (unlike VidLab's `vidlab_sk_` guard) because TopView's docs show
 * raw keys without a documented prefix pattern.
 */
export function resolveTopviewApiKey(): string {
  const key = process.env.TOPVIEW_API_KEY;
  if (!key || key.length < 10) {
    throw new Error(
      'TOPVIEW_API_KEY env var is missing or malformed. Add it to Vercel ' +
        '(Settings → Environment Variables → TOPVIEW_API_KEY = <key from topview.ai>) ' +
        'and redeploy.',
    );
  }
  return key;
}

/**
 * Resolve the TopView UID from env. Per TopView's docs
 * (https://docs.topview.ai/reference/authentication): "To access Topview's
 * API and perform operations, you must authenticate and authorize your
 * requests using the HTTP Topview-Uid header and Authentication header."
 *
 * The UID is NOT a tenant-id you make up — it's the account owner's UID
 * shown on https://www.topview.ai/dashboard/home → top-right → API
 * Settings. It pairs with the API key; one UID per TopView account.
 *
 * For single-account (admin raw-ugc) usage this is one env var. For
 * multi-tenant later, tenants either share this account UID (we front
 * our own metering) or each tenant brings its own TopView account under
 * BYOK — that extension happens by replacing this reader with a per-
 * tenant lookup.
 *
 * Polish-31.0.45 initial build had this as a made-up `mbb-${userId}`
 * string — TopView rejected those with HTTP 401 on file upload.
 */
export function resolveTopviewUid(): string {
  const uid = process.env.TOPVIEW_UID;
  if (!uid || uid.length < 1) {
    throw new Error(
      'TOPVIEW_UID env var is missing. Grab it from ' +
        'https://www.topview.ai/dashboard/home → top-right account menu → ' +
        'API Settings → "Topview Uid" (it sits next to your API Key). Add ' +
        'both as Vercel env vars (TOPVIEW_API_KEY + TOPVIEW_UID) and redeploy.',
    );
  }
  return uid;
}

/**
 * @deprecated Use resolveTopviewUid() instead. Kept for one release while
 * callers are migrated. The `tenantUserId` arg is ignored — TopView's UID
 * is per-account, not per-tenant.
 */
export function topviewUidFor(_tenantUserId: string): string {
  return resolveTopviewUid();
}
