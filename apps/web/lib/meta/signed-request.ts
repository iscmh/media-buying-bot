import 'server-only';
import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Polish-31.0.83: helpers for Meta webhook signed requests.
 *
 * Meta's Deauthorize Callback + Data Deletion Request URLs receive a
 * `signed_request` form field shaped as:
 *
 *   base64url(signature) . base64url(payload)
 *
 * Where `signature = HMAC-SHA256(payload, META_APP_SECRET)` and the
 * payload is a JSON object containing `user_id` + `algorithm` + `issued_at`.
 *
 * Reference: https://developers.facebook.com/docs/facebook-login/guides/advanced/manual-flow/#parsingsr
 *
 * We verify in constant time and only return a parsed payload when the
 * signature matches. Never log the raw signed_request or payload.
 */

export interface MetaSignedRequestPayload {
  /** The Meta user id (app-scoped) who triggered the webhook. */
  user_id: string;
  /** Always 'HMAC-SHA256' for Meta. */
  algorithm: string;
  /** Unix timestamp seconds. */
  issued_at?: number;
  /** Arbitrary other fields Meta may add (e.g. expires, oauth_token). */
  [key: string]: unknown;
}

export class MetaSignedRequestError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'MetaSignedRequestError';
  }
}

function base64UrlDecode(input: string): Buffer {
  // Meta uses base64url (no padding, - and _ instead of + and /).
  const normalized = input.replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (normalized.length % 4)) % 4;
  return Buffer.from(normalized + '='.repeat(padLen), 'base64');
}

/**
 * Parse a Meta `signed_request` and return the payload if the HMAC-SHA256
 * signature verifies against the provided app secret. Throws
 * MetaSignedRequestError on any failure. Comparison is constant-time.
 */
export function parseMetaSignedRequest(
  signedRequest: string,
  appSecret: string,
): MetaSignedRequestPayload {
  if (!signedRequest || typeof signedRequest !== 'string') {
    throw new MetaSignedRequestError('missing', 'signed_request missing');
  }
  if (!appSecret) {
    throw new MetaSignedRequestError('no_secret', 'META_APP_SECRET not configured');
  }
  const dot = signedRequest.indexOf('.');
  if (dot < 0) {
    throw new MetaSignedRequestError('malformed', 'signed_request is not in sig.payload form');
  }
  const sigB64 = signedRequest.slice(0, dot);
  const payloadB64 = signedRequest.slice(dot + 1);

  let sig: Buffer;
  try {
    sig = base64UrlDecode(sigB64);
  } catch {
    throw new MetaSignedRequestError('malformed', 'signature is not base64url');
  }

  const expected = createHmac('sha256', appSecret).update(payloadB64).digest();
  if (sig.length !== expected.length || !timingSafeEqual(sig, expected)) {
    throw new MetaSignedRequestError('bad_signature', 'signature did not verify');
  }

  let payload: MetaSignedRequestPayload;
  try {
    const raw = base64UrlDecode(payloadB64).toString('utf8');
    payload = JSON.parse(raw) as MetaSignedRequestPayload;
  } catch {
    throw new MetaSignedRequestError('bad_payload', 'payload is not JSON');
  }

  if (payload.algorithm !== 'HMAC-SHA256') {
    throw new MetaSignedRequestError(
      'bad_algorithm',
      `unexpected algorithm ${String(payload.algorithm)}`,
    );
  }
  if (!payload.user_id) {
    throw new MetaSignedRequestError('no_user_id', 'payload missing user_id');
  }

  return payload;
}

/**
 * Compute the Graph API `appsecret_proof` for a given access token.
 *
 * Meta requires this on every Graph API request from a production app
 * — it's HMAC-SHA256(accessToken, appSecret), hex-encoded. Prevents a
 * leaked user token from being used against our app without the server
 * secret.
 *
 * Reference: https://developers.facebook.com/docs/graph-api/security
 */
export function appsecretProof(accessToken: string, appSecret: string): string {
  return createHmac('sha256', appSecret).update(accessToken).digest('hex');
}
