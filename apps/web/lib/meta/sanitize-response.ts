/**
 * Polish-31.0.86: redacts Meta Graph API response bodies before they
 * reach audit_logs or error_log. A Meta error body occasionally echoes
 * the token that triggered it (e.g. inside an error message string), so
 * we never log the raw body — only this sanitized copy.
 *
 * Rules:
 *   - Any key whose name (case-insensitive) contains 'token', 'secret',
 *     or 'proof' is replaced with '[REDACTED]'.
 *   - Strings are capped at 2000 chars so an accidentally-long Meta
 *     error (e.g. a stringified HTML page from a proxy) can't bloat
 *     the audit row.
 *   - The output is a fresh object — the input is never mutated.
 */

const REDACTED = '[REDACTED]';
const MAX_STRING_LENGTH = 2000;
const SENSITIVE_KEY_RE = /token|secret|proof/i;

export function sanitizeMetaResponse(body: unknown): unknown {
  return redact(body, 0);
}

function redact(value: unknown, depth: number): unknown {
  // Guard against pathological nesting from an adversarial input.
  if (depth > 12) return '[TRUNCATED_DEPTH]';

  if (value === null || value === undefined) return value;

  if (typeof value === 'string') {
    return value.length > MAX_STRING_LENGTH
      ? `${value.slice(0, MAX_STRING_LENGTH)}…[truncated]`
      : value;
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
      if (SENSITIVE_KEY_RE.test(key)) {
        out[key] = REDACTED;
      } else {
        out[key] = redact(val, depth + 1);
      }
    }
    return out;
  }

  // Functions, symbols, bigints — drop.
  return '[UNSERIALIZABLE]';
}
