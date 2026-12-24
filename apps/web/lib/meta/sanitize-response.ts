/**
 * Polish-31.0.86: redacts Meta Graph API response bodies before they
 * reach audit_logs or error_log. A Meta error body occasionally echoes
 * the token that triggered it (e.g. inside an error message string), so
 * we never log the raw body — only this sanitized copy.
 *
 * Polish-31.0.87 (FIX 8): also scans WITHIN string values for secret
 * patterns, since a token can appear inside an error message or inside
 * a URL fragment embedded in a JSON blob.
 *
 * Rules:
 *   - Any key whose name (case-insensitive) contains 'token', 'secret',
 *     or 'proof' is replaced with '[REDACTED]'.
 *   - Strings are capped at 2000 chars so an accidentally-long Meta
 *     error (e.g. a stringified HTML page from a proxy) can't bloat
 *     the audit row.
 *   - Strings are then scanned for known secret shapes
 *     (EAA* access tokens, long hex strings, access_token=... /
 *     appsecret_proof=... / input_token=... / client_secret=...
 *     fragments) and those matches are replaced with '[REDACTED]'.
 *   - The output is a fresh object — the input is never mutated.
 */

const REDACTED = '[REDACTED]';
const MAX_STRING_LENGTH = 2000;
const SENSITIVE_KEY_RE = /token|secret|proof/i;

// Polish-31.0.87 (FIX 8): patterns that match known secret shapes
// WITHIN string values — used in addition to key-name redaction.
const SECRET_PATTERNS: readonly RegExp[] = [
  // FB access tokens typically start with EAA
  /EAA[A-Za-z0-9_-]{20,}/g,
  // long hex strings (possible appsecret_proof or hashes)
  /\b[A-Fa-f0-9]{32,}\b/g,
  // access_token=... in URL fragments or JSON blobs
  /access_token[=:]\s*[^\s"&]+/gi,
  /appsecret_proof[=:]\s*[^\s"&]+/gi,
  /input_token[=:]\s*[^\s"&]+/gi,
  /client_secret[=:]\s*[^\s"&]+/gi,
];

/**
 * Polish-31.0.89 (FIX 2): exported so audit/error paths can scrub a
 * free-form string (an exception message, a URL fragment) against the
 * same Meta-secret pattern set that `sanitizeMetaResponse` uses on
 * structured bodies.
 */
export function redactSecrets(s: string): string {
  let out = s;
  for (const re of SECRET_PATTERNS) {
    out = out.replace(re, REDACTED);
  }
  return out;
}

/**
 * Polish-31.0.89 (FIX 2): the single safe way to write a thrown
 * fetch-error's text into audit_logs or error_log. Combines
 * `redactSecrets` with a hard length cap so a stray stack trace or
 * HTML error page can't bloat the audit row. Every `catch (err)` on
 * the Meta OAuth + webhook paths funnels through this — raw
 * `err.message` / `err.stack` must never reach the logger.
 */
export function sanitizeException(err: unknown): string {
  const raw = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  return redactSecrets(raw).slice(0, 2000);
}

export function sanitizeMetaResponse(body: unknown): unknown {
  return redact(body, 0);
}

function redact(value: unknown, depth: number): unknown {
  // Guard against pathological nesting from an adversarial input.
  if (depth > 12) return '[TRUNCATED_DEPTH]';

  if (value === null || value === undefined) return value;

  if (typeof value === 'string') {
    const capped =
      value.length > MAX_STRING_LENGTH ? `${value.slice(0, MAX_STRING_LENGTH)}…[truncated]` : value;
    return redactSecrets(capped);
  }

  if (typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }

  if (Array.isArray(value)) {
    return value.map((v) => redact(v, depth + 1));
  }

  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      // Polish-31.0.87 (FIX 8): keys themselves may carry secret shapes
      // (unlikely but possible), so redact the key text too — then the
      // redacted key is the one that lands in the output object.
      const safeKey = redactSecrets(key);
      if (SENSITIVE_KEY_RE.test(key)) {
        out[safeKey] = REDACTED;
      } else {
        out[safeKey] = redact(val, depth + 1);
      }
    }
    return out;
  }

  // Functions, symbols, bigints — drop.
  return '[UNSERIALIZABLE]';
}
