/**
 * Polish-31.0.89 (FIX 2): sanitizeException() runs redactSecrets() +
 * a length cap over any fetch-error message before it is written to
 * audit_logs. An EAA* access token embedded in an error message must
 * be replaced with [REDACTED].
 *
 * Also asserts the Meta OAuth + webhook paths funnel every raw
 * `err instanceof Error ? err.message : String(err)` through
 * sanitizeException — no raw .message or .stack reaches the logger.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { redactSecrets, sanitizeException } from '../lib/meta/sanitize-response';

describe('Polish-31.0.89: sanitizeException', () => {
  it('redacts an EAA* access_token embedded in an Error message', () => {
    const err = new Error(
      'fetch failed: https://graph.facebook.com/me?access_token=EAABwz7XabcdefghijklmnopQRSTUV12345',
    );
    const out = sanitizeException(err);
    expect(out).toContain('[REDACTED]');
    expect(out).not.toMatch(/EAA[A-Za-z0-9_-]{20,}/);
    expect(out).not.toContain('access_token=EAA');
  });

  it('handles non-Error throws (strings, objects)', () => {
    expect(sanitizeException('boom')).toBe('boom');
    expect(typeof sanitizeException({ anything: 1 })).toBe('string');
  });

  it('caps very long messages at 2000 chars', () => {
    const err = new Error('x'.repeat(10_000));
    expect(sanitizeException(err).length).toBeLessThanOrEqual(2000);
  });

  it('redactSecrets catches access_token= / appsecret_proof= / input_token= / client_secret=', () => {
    expect(redactSecrets('u=...&access_token=EAAxyz&foo=bar')).not.toMatch(/EAA/);
    expect(redactSecrets('appsecret_proof=deadbeefdeadbeefdeadbeefdeadbeef')).toContain(
      '[REDACTED]',
    );
    expect(redactSecrets('input_token=EAAxyz')).toContain('[REDACTED]');
    expect(redactSecrets('client_secret=supersekret')).toContain('[REDACTED]');
  });
});

describe('Polish-31.0.89: Meta OAuth + webhook catch blocks use sanitizeException', () => {
  const CALLBACK = readFileSync(resolve(__dirname, '../app/api/meta/callback/route.ts'), 'utf8');
  const DATA_DELETION = readFileSync(
    resolve(__dirname, '../app/api/meta/data-deletion/route.ts'),
    'utf8',
  );
  const GRAPH_API = readFileSync(resolve(__dirname, '../lib/meta/graph-api.ts'), 'utf8');

  it('no raw `err.message` or `err.stack` landing in audit_logs on the callback path', () => {
    // The sed-level pattern that used to carry `err.message` is gone.
    expect(CALLBACK).not.toMatch(/err instanceof Error \? err\.message : String\(err\)/);
    expect(CALLBACK).not.toMatch(/err\.stack/);
    // And sanitizeException is wired in.
    expect(CALLBACK).toMatch(/sanitizeException\(err\)/);
    expect(CALLBACK).toMatch(/from '@\/lib\/meta\/sanitize-response'/);
  });

  it('data-deletion webhook catches funnel through sanitizeException', () => {
    expect(DATA_DELETION).not.toMatch(/err instanceof Error \? err\.message : String\(err\)/);
    expect(DATA_DELETION).toMatch(/sanitizeException\(err\)/);
  });

  it('graph-api fetch-error body carries the sanitized text', () => {
    expect(GRAPH_API).not.toMatch(/err instanceof Error \? err\.message : String\(err\)/);
    expect(GRAPH_API).toMatch(/sanitizeException\(err\)/);
  });
});
