/**
 * Polish-31.0.50 — RESEARCH ARTIFACT, NOT WIRED INTO THE WORKER.
 *
 * TopView Platform API client (platform-backend.topview.ai). Built as
 * scaffolding to migrate off the legacy api.topview.ai avatar flow when
 * the user hit the `pf_`-key wall in 31.0.45-49. Deep research during
 * build revealed the critical finding:
 *
 *   The TopView Platform API (pf_ keys) DOES NOT EXPOSE a photo-based
 *   talking-head avatar model as of 2026-12-18. Only Topview-provider
 *   model on Platform is `topview-t1` (text-to-video, no verbatim-
 *   script support, no voice-ref clone). Other providers on Platform —
 *   Alibaba, ByteDance, Google, OpenAI, Minimax, Kling, Sand AI — are
 *   general video/image/text models without a UGC talking-head flow.
 *
 *   The "Topview Avatar" listed on topview.ai/openapi marketing refers
 *   to the LEGACY api.topview.ai avatar product (sk- keys with the
 *   Topview-Uid pair), not a Platform model.
 *
 * So this client cannot be wired to the admin raw-ugc avatar flow.
 * Kept in the repo as a reference for:
 *   1. If TopView adds photo-avatar to Platform in the future
 *   2. If we want to call Nano Banana (image gen) through Platform as
 *      a replacement for ugc-image-1 (VidLab) in Polish-32
 *   3. Documentation of the Platform's known auth / endpoint shape.
 *
 * All paths and input schemas below are BEST-GUESS. The avatar model
 * path + input fields were never verified against a live Platform
 * endpoint because Platform doesn't offer that model. Do NOT trust
 * them without live-testing.
 *
 * ## Known Platform API patterns (from research — exact avatar schema TBD)
 *
 *   Base URL:   https://platform-backend.topview.ai
 *   Auth:       Authorization: Bearer <pf_...>      (NO Topview-Uid)
 *               Idempotency-Key: <uuid>             (on submit)
 *               Content-Type: application/json      (JSON submits)
 *
 *   List models (diagnostic):
 *     GET /v1/models
 *     → { data: [ { id, provider, type, ... }, ... ] }
 *
 *   File upload (multipart):
 *     POST /api/v1/media/files
 *     form-data: { kind: "image|audio|video", file: <bytes> }
 *     → { download_url: "https://..." }
 *     We pass `download_url` into model inputs instead of S3-presigned fileId.
 *
 *   Submit prediction (model-specific action):
 *     POST /api/v1/models/<provider>/<model>/<action>/predictions
 *     Idempotency-Key header on this call.
 *     body: { input: { ...model-specific fields... } }
 *     → { id, status } (202 queued)
 *
 *   Poll prediction:
 *     GET /api/v1/predictions/<id>
 *     → { id, status, output?: { ... }, error?: {...} }
 *     status enum: "queued" | "running" | "succeeded" | "failed"
 *
 * ## Avatar model endpoint — GUESS until first live call confirms
 *
 * TopView's public openapi page lists "Topview Avatar" as a Topview-provider
 * model. Platform Pattern says model paths look like
 * `/api/v1/models/<provider>/<model>/<action>/predictions`. Best guesses in
 * priority order:
 *   1. /api/v1/models/topview/avatar5/image-to-video/predictions  (newest)
 *   2. /api/v1/models/topview/avatar4/image-to-video/predictions
 *   3. /api/v1/models/topview/photo-avatar/image-to-video/predictions
 *
 * `listPlatformModels()` is the diagnostic — the first worker run calls it
 * and dumps the available topview-provider models into the error / log so
 * we can pin the exact path without more rounds of guessing.
 *
 * Input-schema guess for avatar talking-head:
 *   { image_url, voice_reference_url?, text, aspect_ratio }
 * or Replicate-ish:
 *   { reference_image, script, voice_clone_url, resolution }
 *
 * We'll try one shape; if TopView returns a validation error listing the
 * real field names, the error surfaces that and we iterate.
 */

import type { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { callProvider } from './chokepoint';

export const TOPVIEW_PLATFORM_BASE_URL = 'https://platform-backend.topview.ai';

const DEFAULT_SUBMIT_TIMEOUT_MS = 30_000;
const DEFAULT_POLL_TIMEOUT_MS = 30_000;
const DEFAULT_UPLOAD_TIMEOUT_MS = 180_000;

export type TopviewPlatformStatus = 'queued' | 'running' | 'succeeded' | 'failed';

export interface TopviewPlatformPrediction {
  id: string;
  status: TopviewPlatformStatus;
  output?: {
    video_url?: string;
    url?: string;
    [k: string]: unknown;
  };
  error?: {
    code?: string;
    message?: string;
  };
  model?: string;
  provider?: string;
  created_at?: string;
}

export interface TopviewPlatformModel {
  id: string;
  provider?: string;
  type?: string;
  name?: string;
}

export type TopviewPlatformErrorKind =
  | 'topview_platform_invalid_input'
  | 'topview_platform_unauthorized'
  | 'topview_platform_insufficient'
  | 'topview_platform_rate_limited'
  | 'topview_platform_content_policy'
  | 'topview_platform_transient'
  | 'topview_platform_failed'
  | 'topview_platform_unknown';

export class TopviewPlatformClientError extends Error {
  readonly kind: TopviewPlatformErrorKind;
  readonly httpStatus: number;
  readonly raw: unknown;

  constructor(opts: {
    kind: TopviewPlatformErrorKind;
    httpStatus: number;
    message: string;
    raw?: unknown;
  }) {
    super(opts.message);
    this.name = 'TopviewPlatformClientError';
    this.kind = opts.kind;
    this.httpStatus = opts.httpStatus;
    this.raw = opts.raw;
  }
}

function classifyPlatformError(status: number, body: unknown): TopviewPlatformErrorKind {
  if (status === 401) return 'topview_platform_unauthorized';
  if (status === 402) return 'topview_platform_insufficient';
  if (status === 429) return 'topview_platform_rate_limited';
  if (status >= 500) return 'topview_platform_transient';
  if (status === 400 || status === 422) return 'topview_platform_invalid_input';
  const bodyStr = JSON.stringify(body ?? '').toLowerCase();
  if (bodyStr.includes('content') && bodyStr.includes('polic'))
    return 'topview_platform_content_policy';
  if (bodyStr.includes('credit') || bodyStr.includes('insufficient'))
    return 'topview_platform_insufficient';
  return 'topview_platform_unknown';
}

function authHeaders(apiKey: string, extra?: Record<string, string>): Record<string, string> {
  return {
    Authorization: `Bearer ${apiKey}`,
    'Content-Type': 'application/json',
    ...extra,
  };
}

function throwIfNotOk<T>(
  result: {
    ok: boolean;
    status: number;
    data?: T | null;
    rawBody?: unknown;
    errorMessage?: string;
  },
  op: string,
  diag?: { apiKey?: string },
): T {
  if (!result.ok || result.data === undefined || result.data === null) {
    const bodyExcerpt =
      typeof result.rawBody === 'string'
        ? result.rawBody.slice(0, 300)
        : JSON.stringify(result.rawBody ?? '').slice(0, 300);
    const keyTag = diag?.apiKey
      ? `${diag.apiKey.slice(0, 4)}…${diag.apiKey.slice(-4)} (len=${diag.apiKey.length})`
      : '<n/a>';
    throw new TopviewPlatformClientError({
      kind: classifyPlatformError(result.status, result.rawBody),
      httpStatus: result.status,
      message:
        `${op}: HTTP ${result.status} ${result.errorMessage ?? ''} ` +
        `[sent Authorization=Bearer ${keyTag}] [body: ${bodyExcerpt}]`,
      raw: result.rawBody,
    });
  }
  return result.data;
}

// ─────────────────────────────────────────────────────────────────────────
// listPlatformModels — DIAGNOSTIC so first run learns the real catalog
// ─────────────────────────────────────────────────────────────────────────

/**
 * Lists the models enabled on this `pf_` key. Used as a diagnostic on
 * worker startup so the error surface says WHICH topview-provider avatar
 * models are actually available (the openapi page lists them publicly,
 * but the key's actual enablement can be narrower).
 */
export async function listPlatformModels(input: {
  userId: string;
  apiKey: string;
  generationJobId?: string;
}): Promise<TopviewPlatformModel[]> {
  const result = await callProvider<{ data?: TopviewPlatformModel[] } | TopviewPlatformModel[]>({
    userId: input.userId,
    provider: 'topview',
    url: `${TOPVIEW_PLATFORM_BASE_URL}/v1/models`,
    method: 'GET',
    headers: authHeaders(input.apiKey),
    timeoutMs: DEFAULT_POLL_TIMEOUT_MS,
    generationJobId: input.generationJobId,
  });
  const body = throwIfNotOk(result, 'listPlatformModels', { apiKey: input.apiKey });
  if (Array.isArray(body)) return body;
  if (Array.isArray((body as { data?: TopviewPlatformModel[] }).data)) {
    return (body as { data: TopviewPlatformModel[] }).data;
  }
  return [];
}

// ─────────────────────────────────────────────────────────────────────────
// Upload: multipart POST /api/v1/media/files, returns {download_url}
// ─────────────────────────────────────────────────────────────────────────

export type PlatformFileKind = 'image' | 'audio' | 'video';

/** Upload a buffer to the Platform media API. Returns a download_url the
 * model inputs can reference. */
export async function uploadPlatformFile(input: {
  userId: string;
  apiKey: string;
  buffer: Buffer;
  contentType: string;
  filename: string;
  kind: PlatformFileKind;
  generationJobId?: string;
}): Promise<{ downloadUrl: string }> {
  const form = new FormData();
  form.append('kind', input.kind);
  // Node 18+ Blob accepts Uint8Array; Buffer extends Uint8Array.
  const blob = new Blob([input.buffer as unknown as ArrayBuffer], { type: input.contentType });
  form.append('file', blob, input.filename);

  // We hit this endpoint directly (bypass chokepoint JSON wrap) because
  // callProvider JSON.stringifies the body. Same pattern heygen-video1-
  // client uses for multipart uploads (per the chokepoint JSDoc).
  const res = await fetch(`${TOPVIEW_PLATFORM_BASE_URL}/api/v1/media/files`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${input.apiKey}`,
      // No Content-Type here — fetch sets multipart/form-data with boundary.
    },
    body: form,
    signal: AbortSignal.timeout(DEFAULT_UPLOAD_TIMEOUT_MS),
  });

  const bodyText = await res.text();
  let bodyJson: unknown = null;
  try {
    bodyJson = JSON.parse(bodyText);
  } catch {
    // leave as text
  }

  if (!res.ok) {
    throw new TopviewPlatformClientError({
      kind: classifyPlatformError(res.status, bodyJson ?? bodyText),
      httpStatus: res.status,
      message:
        `uploadPlatformFile: HTTP ${res.status} ${res.statusText} ` +
        `[sent Authorization=Bearer ${input.apiKey.slice(0, 4)}…${input.apiKey.slice(-4)}] ` +
        `[body: ${bodyText.slice(0, 300)}]`,
      raw: bodyJson ?? bodyText,
    });
  }

  const b = (bodyJson ?? {}) as Record<string, unknown>;
  const downloadUrl =
    (b.download_url as string | undefined) ??
    (b.url as string | undefined) ??
    ((b.data as Record<string, unknown> | undefined)?.download_url as string | undefined) ??
    ((b.data as Record<string, unknown> | undefined)?.url as string | undefined);

  if (!downloadUrl || typeof downloadUrl !== 'string') {
    throw new TopviewPlatformClientError({
      kind: 'topview_platform_unknown',
      httpStatus: res.status,
      message: `uploadPlatformFile: 200 but no download_url in response. Body: ${bodyText.slice(0, 300)}`,
      raw: bodyJson,
    });
  }
  return { downloadUrl };
}

/** Upload by URL (server-side fetch then forward). */
export async function uploadPlatformFileFromUrl(input: {
  userId: string;
  apiKey: string;
  sourceUrl: string;
  contentType: string;
  filename: string;
  kind: PlatformFileKind;
  generationJobId?: string;
}): Promise<{ downloadUrl: string }> {
  const res = await fetch(input.sourceUrl, {
    signal: AbortSignal.timeout(DEFAULT_UPLOAD_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new TopviewPlatformClientError({
      kind: 'topview_platform_transient',
      httpStatus: res.status,
      message: `uploadPlatformFileFromUrl.fetch: HTTP ${res.status}`,
    });
  }
  const { Buffer: NodeBuffer } = await import('node:buffer');
  const buffer = NodeBuffer.from(await res.arrayBuffer());
  return uploadPlatformFile({
    userId: input.userId,
    apiKey: input.apiKey,
    buffer,
    contentType: input.contentType,
    filename: input.filename,
    kind: input.kind,
    generationJobId: input.generationJobId,
  });
}

// ─────────────────────────────────────────────────────────────────────────
// Predictions: submit + poll
// ─────────────────────────────────────────────────────────────────────────

export interface SubmitPlatformPredictionInput {
  userId: string;
  apiKey: string;
  /** Full model path, e.g. "topview/avatar5/image-to-video". */
  modelPath: string;
  /** Model-specific input fields. */
  input: Record<string, unknown>;
  idempotencyKey?: string;
  generationJobId?: string;
}

export async function submitPlatformPrediction(
  input: SubmitPlatformPredictionInput,
): Promise<TopviewPlatformPrediction> {
  const idempotencyKey = input.idempotencyKey ?? randomUUID();
  const result = await callProvider<
    { data?: TopviewPlatformPrediction } | TopviewPlatformPrediction
  >({
    userId: input.userId,
    provider: 'topview',
    url: `${TOPVIEW_PLATFORM_BASE_URL}/api/v1/models/${input.modelPath}/predictions`,
    method: 'POST',
    headers: authHeaders(input.apiKey, { 'Idempotency-Key': idempotencyKey }),
    body: { input: input.input },
    requestBodyForLog: {
      // Log input keys only, not values — our inputs include signed URLs
      // that act as credentials of their own.
      input: Object.fromEntries(
        Object.entries(input.input).map(([k, v]) => [
          k,
          typeof v === 'string' ? `<${v.length} chars>` : '<obj>',
        ]),
      ),
    },
    timeoutMs: DEFAULT_SUBMIT_TIMEOUT_MS,
    generationJobId: input.generationJobId,
  });
  const body = throwIfNotOk(result, 'submitPlatformPrediction', { apiKey: input.apiKey });
  if ((body as { data?: TopviewPlatformPrediction }).data) {
    return (body as { data: TopviewPlatformPrediction }).data;
  }
  return body as TopviewPlatformPrediction;
}

export async function pollPlatformPrediction(input: {
  userId: string;
  apiKey: string;
  predictionId: string;
  generationJobId?: string;
}): Promise<TopviewPlatformPrediction> {
  const result = await callProvider<
    { data?: TopviewPlatformPrediction } | TopviewPlatformPrediction
  >({
    userId: input.userId,
    provider: 'topview',
    url: `${TOPVIEW_PLATFORM_BASE_URL}/api/v1/predictions/${encodeURIComponent(input.predictionId)}`,
    method: 'GET',
    headers: authHeaders(input.apiKey),
    timeoutMs: DEFAULT_POLL_TIMEOUT_MS,
    generationJobId: input.generationJobId,
  });
  const body = throwIfNotOk(result, 'pollPlatformPrediction', { apiKey: input.apiKey });
  if ((body as { data?: TopviewPlatformPrediction }).data) {
    return (body as { data: TopviewPlatformPrediction }).data;
  }
  return body as TopviewPlatformPrediction;
}

export function isPlatformTerminal(status: TopviewPlatformStatus): boolean {
  return status === 'succeeded' || status === 'failed';
}

// ─────────────────────────────────────────────────────────────────────────
// Env resolution
// ─────────────────────────────────────────────────────────────────────────

export function resolveTopviewPlatformApiKey(): string {
  const key = process.env.TOPVIEW_API_KEY;
  if (!key || key.length < 10) {
    throw new Error(
      'TOPVIEW_API_KEY env var is missing or malformed. For the Platform ' +
        'API chain, use a `pf_...` key from https://platform.topview.ai.',
    );
  }
  return key;
}
